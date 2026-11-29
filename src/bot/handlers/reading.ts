import { Env } from "../../types";
import { TelegramCallbackQuery, InlineKeyboardButton } from "../types";
import { sendMessage, answerCallbackQuery, editMessageText, editMessageReplyMarkup } from "../telegram-api";
import { getOrCreateUser, DbUser } from "../../db/users";
import {
  getReadingTextsCount,
  getPaginatedReadingTexts,
} from "../../db/texts";
import { pe } from "../premium-emojis";
import {
  createReadingSession,
  getReadingSessionById,
  getSessionStats,
  prepareUpdateSessionXp,
  getNewCorrectCount,
  getTextQuestionCount,
  addRemainingExamQuestions,
  getExamQuestion,
  getUnansweredPositions,
  ExamQuestion,
  ReadingSession
} from "../../db/reading";
import { queryAll, queryOne, execute, prepare, SqlGuard, batch } from "../../db/client";
import { escapeHtml } from "../../utils/html";
import { calculateAndPrepareXpForReading, checkAndUpdateStreak } from "../../db/xp";
import { evaluateThresholdBadges } from "../../db/badges";
import { notifyNewBadges } from "./medals";
import { CB_PREFIX, STALE_SESSION_HOURS } from "../../config/constants";
import { getTrainingMenuKeyboard } from "../keyboards";
import { optionLetterToNumber } from "../../utils/options";

interface SummaryQuestionRow {
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: string;
  explanation_text: string | null;
  is_correct: number | null;
}

const ITEMS_PER_PAGE = 20;

/**
 * Build inline keyboard for reading text list with pagination.
 */
function buildReadingInlineKeyboard(
  texts: { id: number; title: string }[],
  currentPage: number,
  totalPages: number
): { inline_keyboard: InlineKeyboardButton[][] } {
  const keyboard: InlineKeyboardButton[][] = [];

  // Each text gets its own row as an inline button
  for (const t of texts) {
    keyboard.push([{ text: `📄 ${t.title}`, callback_data: `${CB_PREFIX.READING_TEXT}:${t.id}` }]);
  }

  // Navigation row (◀️ = back/previous, ▶️ = forward/next)
  const navRow: InlineKeyboardButton[] = [];
  if (currentPage > 1) {
    navRow.push({ text: "◀️ صفحه قبل", callback_data: `${CB_PREFIX.READING_TEXT}:page_${currentPage - 1}` });
  }
  if (currentPage < totalPages) {
    navRow.push({ text: "صفحه بعد ▶️", callback_data: `${CB_PREFIX.READING_TEXT}:page_${currentPage + 1}` });
  }
  if (navRow.length > 0) {
    keyboard.push(navRow);
  }

  // Back button
  keyboard.push([{ text: "🏠 بازگشت به منوی تمرین", callback_data: `${CB_PREFIX.READING_TEXT}:back` }]);

  return { inline_keyboard: keyboard };
}

/**
 * Show the reading text selection menu with paginated inline buttons.
 * @param env - The worker environment containing the D1 database binding
 * @param chatId - The Telegram chat ID to send the menu to
 * @param page - The page number to display (defaults to 1)
 * @returns void
 */
export async function startReadingMenuForUser(env: Env, chatId: number, page: number = 1): Promise<void> {
  const totalCount = await getReadingTextsCount(env);
  if (totalCount === 0) {
    await sendMessage(env, chatId, "فعلاً هیچ متنی برای تست درک مطلب ثبت نشده ❗️", {
      reply_markup: getTrainingMenuKeyboard()
    });
    return;
  }

  const totalPages = Math.ceil(totalCount / ITEMS_PER_PAGE);

  if (page < 1) page = 1;
  if (page > totalPages) page = totalPages;

  const offset = (page - 1) * ITEMS_PER_PAGE;

  const texts = await getPaginatedReadingTexts(env, ITEMS_PER_PAGE, offset);
  const textItems = texts.map(t => ({ id: t.id, title: t.title }));

  await sendMessage(
    env,
    chatId,
    `${pe("📚")} <b>متون درک مطلب</b>\n<i>صفحه ${page} از ${totalPages}</i>\n\nیکی از متن‌ها رو انتخاب کن 👇`,
    {
      reply_markup: buildReadingInlineKeyboard(textItems, page, totalPages)
    }
  );
}

/**
 * Check if user has a stale active reading session and handle it.
 * - If session is older than STALE_SESSION_HOURS: auto-cancel it, return false (no message sent).
 * - If session is active and fresh: send "you have an active session" message, return true.
 * - If no active session: return false.
 *
 * Returns `true` if a message was sent (caller should return early), `false` otherwise.
 */
export async function checkAndCancelStaleSession(env: Env, user: DbUser, chatId: number): Promise<boolean> {
  const activeReadingSession = await queryOne<{ id: number; started_at: string }>(
    env,
    `SELECT id, started_at FROM reading_sessions WHERE user_id = ? AND status = 'in_progress'`,
    [user.id]
  );
  if (activeReadingSession) {
    const sessionAgeHours = (Date.now() - new Date(activeReadingSession.started_at).getTime()) / (1000 * 60 * 60);

    if (sessionAgeHours > STALE_SESSION_HOURS) {
      // Auto-cancel stale sessions
      await execute(
        env,
        `UPDATE reading_sessions SET status = 'cancelled' WHERE id = ?`,
        [activeReadingSession.id]
      );
    } else {
      await sendMessage(
        env,
        chatId,
        "📖 یه آزمون درک مطلب نیمه‌کاره داری!\n" +
          "بالاتر برو و به سوال‌ها جواب بده، بعد «🏁 پایان آزمون» رو بزن.\n" +
          "یا همین‌جا یکی از دکمه‌های زیر رو انتخاب کن 👇",
        { reply_markup: examControlsKeyboard(activeReadingSession.id) }
      );
      return true;
    }
  }

  return false;
}

/**
 * Handle the callback when a user selects a reading text (or pagination/back action).
 * @param env - The worker environment containing the D1 database binding
 * @param callbackQuery - The Telegram callback query from the inline button press
 * @returns void
 */
export async function handleReadingTextChosen(env: Env, callbackQuery: TelegramCallbackQuery): Promise<void> {
  const data = callbackQuery.data ?? "";
  const parts = data.split(":");
  if (parts.length !== 2 || parts[0] !== CB_PREFIX.READING_TEXT) {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }

  const value = parts[1];
  const message = callbackQuery.message;
  if (!message) {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }
  const chatId = message.chat.id;
  const messageId = message.message_id;

  // Handle "back to training menu"
  if (value === "back") {
    await answerCallbackQuery(env, callbackQuery.id);
    await editMessageText(env, chatId, messageId, "به منوی تمرین‌ها برگشتی 👇");
    await sendMessage(env, chatId, "یکی از گزینه‌ها رو انتخاب کن:", {
      reply_markup: getTrainingMenuKeyboard()
    });
    return;
  }

  // Handle pagination: page_N
  if (value.startsWith("page_")) {
    const page = parseInt(value.replace("page_", ""), 10);
    if (!isNaN(page) && page >= 1) {
      await answerCallbackQuery(env, callbackQuery.id);

      // Re-render the text list on the same message
      const totalCount = await getReadingTextsCount(env);
      if (totalCount === 0) {
        await editMessageText(env, chatId, messageId, "فعلاً هیچ متنی برای تست درک مطلب ثبت نشده ❗️");
        return;
      }
      const totalPages = Math.ceil(totalCount / ITEMS_PER_PAGE);
      const safePage = Math.min(Math.max(page, 1), totalPages);
      const offset = (safePage - 1) * ITEMS_PER_PAGE;
      const texts = await getPaginatedReadingTexts(env, ITEMS_PER_PAGE, offset);
      const textItems = texts.map(t => ({ id: t.id, title: t.title }));

      await editMessageText(
        env,
        chatId,
        messageId,
        `${pe("📚")} <b>متون درک مطلب</b>\n<i>صفحه ${safePage} از ${totalPages}</i>\n\nیکی از متن‌ها رو انتخاب کن 👇`,
        { reply_markup: buildReadingInlineKeyboard(textItems, safePage, totalPages) }
      );
      return;
    }
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }

  // Handle "start_<id>": user confirmed the prompt and wants to begin the exam.
  if (value.startsWith("start_")) {
    const startTextId = Number(value.replace("start_", ""));
    if (!Number.isFinite(startTextId)) {
      await answerCallbackQuery(env, callbackQuery.id);
      return;
    }

    const user = await getOrCreateUser(env, callbackQuery.from);

    // Cancel any existing active reading session for this user
    const activeSession = await queryOne<ReadingSession>(
      env,
      `SELECT * FROM reading_sessions WHERE user_id = ? AND status = 'in_progress'`,
      [user.id]
    );
    if (activeSession) {
      await execute(env, `UPDATE reading_sessions SET status = 'cancelled' WHERE id = ?`, [activeSession.id]);
    }

    // Size the session to the FULL set of questions for this text, so the user
    // is asked every question, exam-style.
    const [questionCount, readingText] = await Promise.all([
      getTextQuestionCount(env, startTextId),
      queryOne<{ title: string; body_en: string }>(
        env,
        `SELECT title, body_en FROM reading_texts WHERE id = ?`,
        [startTextId]
      ),
    ]);
    if (questionCount === 0) {
      await answerCallbackQuery(env, callbackQuery.id);
      await editMessageText(env, chatId, messageId, "برای این متن هنوز سوالی ثبت نشده است ❗️");
      await sendMessage(env, chatId, "به منوی تمرین‌ها برمی‌گردی 👇", {
        reply_markup: getTrainingMenuKeyboard()
      });
      return;
    }

    const session = await createReadingSession(env, user.id, startTextId, questionCount);
    const questions = await addRemainingExamQuestions(env, session, user.id);

    await answerCallbackQuery(env, callbackQuery.id, "آزمون شروع شد ✏️", false);

    if (questions.length === 0) {
      await execute(env, `UPDATE reading_sessions SET status = 'cancelled' WHERE id = ?`, [session.id]);
      await editMessageText(env, chatId, messageId, "برای این متن هنوز سوالی ثبت نشده است ❗️");
      await sendMessage(env, chatId, "به منوی تمرین‌ها برمی‌گردی 👇", {
        reply_markup: getTrainingMenuKeyboard()
      });
      return;
    }

    await editMessageText(
      env,
      chatId,
      messageId,
      `${pe("📖")} <b>آزمون درک مطلب شروع شد</b>\n` +
        `این آزمون <b>${questions.length}</b> سوال داره و همه‌ی سوال‌ها همین پایین اومدن.\n\n` +
        `👆👇 بالا و پایین برو و به هر ترتیبی که دوست داری جواب بده.\n` +
        `✏️ تا قبل از پایان، هر جوابی رو خواستی می‌تونی عوض کنی.\n` +
        `🏁 آخرش دکمه‌ی «پایان آزمون» رو بزن تا نتیجه و پاسخنامه رو ببینی. موفق باشی ✍️`
    );

    if (readingText) {
      await sendReadingPassage(env, chatId, readingText.title, readingText.body_en);
    }
    await sendExamQuestions(env, session.id, questions, chatId);
    await sendExamControls(env, session.id, chatId);
    return;
  }

  // Handle text selection: numeric text ID -> show a "ready to start?" prompt.
  const textId = Number(value);
  if (!Number.isFinite(textId)) {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }

  const questionCount = await getTextQuestionCount(env, textId);
  await answerCallbackQuery(env, callbackQuery.id);

  if (questionCount === 0) {
    await editMessageText(env, chatId, messageId, "برای این متن هنوز سوالی ثبت نشده است ❗️");
    await sendMessage(env, chatId, "به منوی تمرین‌ها برمی‌گردی 👇", {
      reply_markup: getTrainingMenuKeyboard()
    });
    return;
  }

  await editMessageText(
    env,
    chatId,
    messageId,
    `${pe("📖")} <b>تست درک مطلب</b>\n\n` +
      `این متن <b>${questionCount}</b> سوال داره.\n\n` +
      `اول متن رو برات می‌فرستیم، بعد همه‌ی سوال‌ها رو یکجا.\n` +
      `• به هر ترتیبی خواستی جواب بده و هر وقت خواستی جوابت رو عوض کن.\n` +
      `• وسط آزمون درست/غلط رو نمی‌گیم.\n` +
      `• آخرش دکمه‌ی «🏁 پایان آزمون» رو بزن تا نتیجه و پاسخنامه‌ی کامل رو ببینی.\n\n` +
      `آماده‌ای شروع کنی؟ 👇`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ شروع آزمون", callback_data: `${CB_PREFIX.READING_TEXT}:start_${textId}` }],
          [{ text: "◀️ بازگشت به منوی تمرین", callback_data: `${CB_PREFIX.READING_TEXT}:back` }]
        ]
      }
    }
  );
}

// --- Exam messages ---

const OPTION_LETTERS = ["A", "B", "C", "D"] as const;
const OPTION_KEYCAPS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣"];

/**
 * Text of one exam question message. When `chosen` is given, a line under the
 * options says which option the learner picked (no right/wrong hint).
 */
export function buildExamQuestionText(q: ExamQuestion, chosen?: string): string {
  let text =
    `<i>سوال ${q.idx} از ${q.total}</i>\n${pe("📖")} <b>${q.question_text}</b>\n\n` +
    `1️⃣  ${q.option_a}\n` +
    `2️⃣  ${q.option_b}\n` +
    `3️⃣  ${q.option_c}\n` +
    `4️⃣  ${q.option_d}`;
  if (chosen) {
    text += `\n\n🔘 جوابت: <b>گزینه ${optionLetterToNumber(chosen)}</b>\n<i>(تا قبل از پایان آزمون می‌تونی عوضش کنی)</i>`;
  }
  return text;
}

/** Answer buttons of one exam question; the chosen option (if any) is marked. */
export function buildExamQuestionKeyboard(
  sessionId: number,
  questionId: number,
  chosen?: string
): { inline_keyboard: InlineKeyboardButton[][] } {
  return {
    inline_keyboard: [
      OPTION_LETTERS.map((letter, i) => ({
        text: chosen === letter ? `🔘 ${i + 1}` : OPTION_KEYCAPS[i],
        callback_data: `${CB_PREFIX.READING_ANSWER}:${sessionId}:${questionId}:${letter}`,
        style: chosen === letter ? "success" : "primary",
      })),
    ],
  };
}

/** Buttons of the exam's control message (finish / cancel). */
function examControlsKeyboard(sessionId: number): { inline_keyboard: InlineKeyboardButton[][] } {
  return {
    inline_keyboard: [
      [{ text: "🏁 پایان آزمون و دیدن نتیجه", callback_data: `${CB_PREFIX.READING_ANSWER}:${sessionId}:0:FIN`, style: "success" }],
      [{ text: "❌ انصراف و خروج", callback_data: `${CB_PREFIX.READING_ANSWER}:${sessionId}:0:CANCEL`, style: "danger" }],
    ],
  };
}

const EXAM_CONTROLS_TEXT =
  `🏁 <b>آخر آزمون</b>\n\n` +
  `هر وقت جواب سوال‌ها رو دادی، دکمه‌ی زیر رو بزن تا نتیجه و پاسخنامه رو ببینی.\n` +
  `<i>اگه سوالی رو جا انداخته باشی، قبل از پایان بهت می‌گیم.</i>`;

/** Send the exam's control message (always the last message of the exam). */
async function sendExamControls(env: Env, sessionId: number, chatId: number): Promise<void> {
  await sendMessage(env, chatId, EXAM_CONTROLS_TEXT, { reply_markup: examControlsKeyboard(sessionId) });
}

/** Send every question of the exam as its own message, in exam order. */
async function sendExamQuestions(env: Env, sessionId: number, questions: ExamQuestion[], chatId: number): Promise<void> {
  for (const q of questions) {
    await sendMessage(env, chatId, buildExamQuestionText(q), {
      reply_markup: buildExamQuestionKeyboard(sessionId, q.id),
    });
  }
}

/** Split a passage into Telegram-sized pieces, breaking on paragraphs, then lines, then spaces. */
export function splitPassage(body: string, maxLen: number = 3500): string[] {
  const pieces: string[] = [];
  let rest = body.trim();
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen);
    let cut = window.lastIndexOf("\n\n");
    if (cut < maxLen / 2) cut = window.lastIndexOf("\n");
    if (cut < maxLen / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = maxLen;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

/** Send the reading passage (escaped, split if it is long) before the questions. */
async function sendReadingPassage(env: Env, chatId: number, title: string, body: string): Promise<void> {
  const pieces = splitPassage(body ?? "");
  if (pieces.length === 0) return;
  for (let i = 0; i < pieces.length; i++) {
    const header = i === 0 ? `📄 <b>${escapeHtml(title)}</b>\n\n` : "";
    await sendMessage(env, chatId, header + escapeHtml(pieces[i]));
  }
}

/**
 * Handle every button of a running reading exam. Callback data:
 *   ra:<session>:<question>:A|B|C|D → record / change the answer
 *   ra:<session>:0:FIN              → finish (asks first if questions are unanswered)
 *   ra:<session>:0:FINC             → finish even with unanswered questions
 *   ra:<session>:0:BACK             → "let me go back and answer"
 *   ra:<session>:<question>:CANCEL  → cancel the exam
 *   ra:<session>:<question>:SKIP    → legacy button from the old one-by-one flow
 * @param env - The worker environment containing the D1 database binding
 * @param callbackQuery - The Telegram callback query from the button press
 * @returns void
 */
export async function handleReadingAnswerCallback(env: Env, callbackQuery: TelegramCallbackQuery): Promise<void> {
  const data = callbackQuery.data ?? "";
  const parts = data.split(":");
  if (parts.length !== 4 || parts[0] !== CB_PREFIX.READING_ANSWER) {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }

  const sessionId = Number(parts[1]);
  const questionId = Number(parts[2]);
  const action = parts[3];

  if (!Number.isFinite(sessionId) || !Number.isFinite(questionId)) {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }

  const message = callbackQuery.message;
  if (!message) {
    await answerCallbackQuery(env, callbackQuery.id);
    return;
  }
  const chatId = message.chat.id;
  const messageId = message.message_id;

  const [user, session] = await Promise.all([
    getOrCreateUser(env, callbackQuery.from),
    getReadingSessionById(env, sessionId),
  ]);
  if (!session || session.user_id !== user.id) {
    await answerCallbackQuery(env, callbackQuery.id, "این تست دیگر در دسترس نیست.");
    return;
  }
  if (session.status !== "in_progress") {
    const note = session.status === "completed" ? "این آزمون تموم شده ✅" : "این آزمون لغو شده.";
    await Promise.all([
      answerCallbackQuery(env, callbackQuery.id, note),
      editMessageReplyMarkup(env, chatId, messageId),
    ]);
    return;
  }

  if (action === "CANCEL") {
    await execute(env, "UPDATE reading_sessions SET status = 'cancelled' WHERE id = ? AND status = 'in_progress'", [sessionId]);
    await Promise.all([
      answerCallbackQuery(env, callbackQuery.id, "آزمون لغو شد 🚫", false),
      editMessageReplyMarkup(env, chatId, messageId),
    ]);
    await sendMessage(env, chatId, "تست متوقف شد. به منوی تمرین‌ها برگشتی 👇", {
      reply_markup: getTrainingMenuKeyboard()
    });
    return;
  }

  if (action === "FIN" || action === "FINC") {
    if (action === "FIN") {
      const unanswered = await getUnansweredPositions(env, sessionId);
      if (unanswered.length > 0) {
        await answerCallbackQuery(env, callbackQuery.id);
        const list = unanswered.join("، ");
        await editMessageText(
          env,
          chatId,
          messageId,
          `⚠️ <b>هنوز ${unanswered.length} سوال بی‌جواب داری</b>\n` +
            `سوال ${list}\n\n` +
            `اگه الان تموم کنی، این سوال‌ها «بی‌جواب» حساب میشن.\n` +
            `می‌خوای برگردی و جوابشون بدی؟`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "✏️ برمی‌گردم جواب میدم", callback_data: `${CB_PREFIX.READING_ANSWER}:${sessionId}:0:BACK`, style: "primary" }],
                [{ text: "🏁 همین الان تموم کن", callback_data: `${CB_PREFIX.READING_ANSWER}:${sessionId}:0:FINC` }],
              ],
            },
          }
        );
        return;
      }
    }
    await Promise.all([
      answerCallbackQuery(env, callbackQuery.id, "آزمون تموم شد 🏁", false),
      editMessageText(env, chatId, messageId, "🏁 <b>آزمون تموم شد.</b> نتیجه رو پایین ببین 👇"),
    ]);
    await sendReadingSummary(env, user, session, chatId);
    return;
  }

  if (action === "BACK") {
    await Promise.all([
      answerCallbackQuery(env, callbackQuery.id, "باشه! بالا برو و جواب بده، بعد دوباره دکمه‌ی پایان رو بزن 👆", true),
      editMessageText(env, chatId, messageId, EXAM_CONTROLS_TEXT, { reply_markup: examControlsKeyboard(sessionId) }),
    ]);
    return;
  }

  if (action === "SKIP") {
    // Old one-by-one exam button: the question simply stays unanswered.
    await Promise.all([
      answerCallbackQuery(env, callbackQuery.id, "⏭ بی‌جواب موند", false),
      editMessageReplyMarkup(env, chatId, messageId),
    ]);
    await upgradeLegacySession(env, user, session, chatId);
    return;
  }

  if (!(OPTION_LETTERS as readonly string[]).includes(action)) {
    await answerCallbackQuery(env, callbackQuery.id, "گزینه نامعتبر");
    return;
  }

  const question = await getExamQuestion(env, sessionId, user.id, questionId);
  if (!question) {
    await answerCallbackQuery(env, callbackQuery.id, "سوال پیدا نشد.");
    return;
  }

  // Record (or change) the answer. Guarded on the session still running so a
  // tap that races the finish button can't change a graded exam.
  const updateResult = await execute(
    env,
    `UPDATE user_text_question_history
     SET is_correct = ?, answered_at = ?
     WHERE reading_session_id = ?
       AND user_id = ?
       AND question_id = ?
       AND EXISTS (SELECT 1 FROM reading_sessions WHERE id = ? AND status = 'in_progress')`,
    [action === question.correct_option ? 1 : 0, new Date().toISOString(), session.id, user.id, questionId, session.id]
  );
  if (updateResult.meta.changes === 0) {
    await answerCallbackQuery(env, callbackQuery.id, "این آزمون تموم شده ✅");
    return;
  }

  // Exam-style: no right/wrong hint — just show which option is picked.
  await Promise.all([
    answerCallbackQuery(env, callbackQuery.id, `✔️ گزینه ${optionLetterToNumber(action)} ثبت شد`, false),
    editMessageText(env, chatId, messageId, buildExamQuestionText(question, action), {
      reply_markup: buildExamQuestionKeyboard(session.id, questionId, action),
    }),
  ]);

  // Sessions started before the all-at-once exam only hold the questions shown
  // so far; send the rest (plus the finish button) so they can still finish.
  if (question.total < session.num_questions) {
    await upgradeLegacySession(env, user, session, chatId);
  }
}

/**
 * A session from the old one-question-at-a-time flow: add and send its missing
 * questions and the finish button, so the learner can complete it normally.
 */
async function upgradeLegacySession(env: Env, user: DbUser, session: ReadingSession, chatId: number): Promise<void> {
  const added = await addRemainingExamQuestions(env, session, user.id);
  if (added.length === 0) {
    return;
  }
  await sendExamQuestions(env, session.id, added, chatId);
  await sendExamControls(env, session.id, chatId);
}

async function sendReadingSummary(
  env: Env,
  user: DbUser,
  session: ReadingSession,
  chatId: number
): Promise<void> {
  // Read everything needed for XP + the summary first (side-effect-free).
  const stats = await getSessionStats(env, session.id);
  const total = stats.total;
  const correct = stats.correct;

  const rows = await queryAll<SummaryQuestionRow>(
    env,
    `
    SELECT
      q.question_text,
      q.option_a,
      q.option_b,
      q.option_c,
      q.option_d,
      q.correct_option,
      q.explanation_text,
      h.is_correct
    FROM user_text_question_history h
    JOIN text_questions q ON q.id = h.question_id
    WHERE h.reading_session_id = ?
    ORDER BY h.id ASC
    `,
    [session.id]
  );

  const newCorrectCount = await getNewCorrectCount(env, session.id, user.id);

  // Exactly-once + fully atomic: award XP and flip the session
  // in_progress -> completed as ONE DB.batch() (single transaction). The XP
  // statements are gated on the session still being in_progress and the
  // completion runs LAST, so the winning transaction awards XP and completes
  // together (all-or-nothing), while any duplicate finish becomes a no-op. There
  // is no partial-failure window where the session is marked completed but XP is
  // lost (Gemini's concern), nor one where XP is granted twice.
  const completedAt = new Date().toISOString();
  const guard: SqlGuard = {
    sql: `EXISTS (SELECT 1 FROM reading_sessions WHERE id = ? AND status = 'in_progress')`,
    params: [session.id],
  };

  const { totalXp, stmts: xpStmts } = calculateAndPrepareXpForReading(env, user.id, session.id, newCorrectCount, total, guard);

  const batchStatements: D1PreparedStatement[] = [...xpStmts];
  // Questions left blank count as "بدون پاسخ": mark them processed (answered_at
  // set, is_correct NULL) like the old skip button did, and store the final score.
  batchStatements.push(prepare(
    env,
    `UPDATE user_text_question_history SET answered_at = ?
     WHERE reading_session_id = ? AND answered_at IS NULL AND ${guard.sql}`,
    [completedAt, session.id, ...guard.params]
  ));
  batchStatements.push(prepare(
    env,
    `UPDATE reading_sessions SET num_correct = ? WHERE id = ? AND ${guard.sql}`,
    [correct, session.id, ...guard.params]
  ));
  if (totalXp > 0) {
    batchStatements.push(prepareUpdateSessionXp(env, session.id, totalXp, guard));
  }
  // Completion LAST so the gates above evaluate against the pre-completion state.
  batchStatements.push(prepare(
    env,
    `UPDATE reading_sessions SET status = 'completed', completed_at = ? WHERE id = ? AND status = 'in_progress'`,
    [completedAt, session.id]
  ));

  const results = await batch(env, batchStatements);
  const completionResult = results[results.length - 1];
  if (!completionResult || completionResult.meta.changes === 0) {
    // Already completed by a concurrent/duplicate finish — XP not double-awarded.
    return;
  }

  const streakMsg = await checkAndUpdateStreak(env, user.id);
  if (streakMsg) {
    await sendMessage(env, chatId, streakMsg);
  }

  // Reading session completed (runs once, guarded above) — evaluate medals.
  const freshBadges = await evaluateThresholdBadges(env, user.id);
  await notifyNewBadges(env, chatId, freshBadges);

  // Skipped = processed history rows the user chose to leave blank (is_correct NULL).
  const skipped = rows.filter((r) => r.is_correct === null).length;

  let text = `${pe("📊")} <b>نتیجه‌ی تست درک مطلب</b>\n`;
  text += `━━━━━━━━━━━━━━\n`;
  const wrong = rows.filter((r) => r.is_correct === 0).length;
  text += `✅ پاسخ‌های درست: <b>${correct}</b> از <b>${total}</b>\n`;
  if (wrong > 0) {
    text += `❌ پاسخ‌های غلط: <b>${wrong}</b>\n`;
  }
  if (skipped > 0) {
    text += `⬜️ بدون پاسخ: <b>${skipped}</b>\n`;
  }

  if (totalXp > 0) {
    text += `${pe("⭐️")} XP دریافتی: <b>+${totalXp}</b>\n`;
  } else if (correct > 0) {
    text += `${pe("⭐️")} XP دریافتی: <b>0</b> <i>(تکراری)</i>\n`;
  }

  await sendMessage(env, chatId, text);

  // Answer key (پاسخنامه): for each question show whether the user got it right,
  // the correct option, and the descriptive explanation when the question has one.
  // Sent in chunks because a full-text exam can have many questions and long
  // explanations that exceed Telegram's per-message size limit.
  if (rows.length > 0) {
    const blocks = rows.map((r, idx) => {
      const qNum = idx + 1;
      const correctOptionNum = optionLetterToNumber(r.correct_option);
      const correctText = getOptionTextForRow(r, r.correct_option);
      const status = r.is_correct === 1 ? "✅" : r.is_correct === 0 ? "❌" : "⬜️";
      let block = `${qNum}) ${status} گزینه ${correctOptionNum}: <b>${correctText}</b>`;
      const explanation = (r.explanation_text ?? "").trim();
      if (explanation) {
        block += `\n   📝 ${explanation}`;
      }
      return block;
    });

    const MAX_LEN = 3500;
    let chunk = `📋 <b>پاسخنامه:</b>\n`;
    for (const block of blocks) {
      const piece = `\n${block}\n`;
      if (chunk.length + piece.length > MAX_LEN) {
        await sendMessage(env, chatId, chunk);
        chunk = "";
      }
      chunk += piece;
    }
    if (chunk.trim().length > 0) {
      await sendMessage(env, chatId, chunk);
    }
  }

  await sendMessage(env, chatId, `${pe("💪")} خسته نباشی! چه کار دیگه‌ای می‌خوای انجام بدی؟`, {
    reply_markup: getTrainingMenuKeyboard()
  });
}

function getOptionTextForRow(row: SummaryQuestionRow, letter: string): string {
  switch (letter) {
    case "A": return row.option_a;
    case "B": return row.option_b;
    case "C": return row.option_c;
    case "D": return row.option_d;
    default: return "";
  }
}
