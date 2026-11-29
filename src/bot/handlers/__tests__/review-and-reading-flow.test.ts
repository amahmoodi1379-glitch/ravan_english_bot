/**
 * End-to-end flow tests over the real schema (in-memory SQLite standing in for
 * D1) with a fake Telegram API: review-word filters (lesson / book order /
 * level) and the all-questions-at-once reading exam.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestD1, mockTelegram, TgCall } from "../../../test-utils/sqlite-d1";
import { handleLeitnerCallback } from "../leitner";
import { handleReadingTextChosen, handleReadingAnswerCallback } from "../reading";
import type { Env } from "../../../types";
import type { TelegramCallbackQuery } from "../../types";

const TG_USER = { id: 555, is_bot: false, first_name: "Test" };
const CHAT_ID = 555;

let env: Env;
let raw: ReturnType<typeof createTestD1>["raw"];
let tg: ReturnType<typeof mockTelegram>;

function cb(data: string, messageId = 1): TelegramCallbackQuery {
  return {
    id: "cbq",
    from: TG_USER,
    data,
    message: { message_id: messageId, chat: { id: CHAT_ID, type: "private" }, date: 0 },
  } as unknown as TelegramCallbackQuery;
}

function buttons(call: TgCall): { text: string; callback_data: string }[] {
  const markup = call.body.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

const sent = () => tg.calls.filter((c) => c.method === "sendMessage");

beforeEach(() => {
  const d1 = createTestD1();
  raw = d1.raw;
  env = { DB: d1.db, TELEGRAM_BOT_TOKEN: "t", TELEGRAM_WEBHOOK_SECRET: "s" } as Env;
  tg = mockTelegram();
  raw.exec(`INSERT INTO users (telegram_id, first_name, display_name, is_approved) VALUES (555, 'Test', 'Test', 1)`);
});

afterEach(() => tg.restore());

describe("review words: choose how to review", () => {
  beforeEach(() => {
    // 2 lessons x 2 words, all due; plus one word of lesson B not yet due.
    const words = [
      ["apple", "سیب", 1, "Lesson A", 1],
      ["bread", "نان", 1, "Lesson A", 2],
      ["cloud", "ابر", 2, "Lesson B", 3],
      ["delta", "دلتا", 2, "Lesson B", 4],
      ["eagle", "عقاب", 2, "Lesson B", 5],
    ];
    words.forEach(([en, fa, level, lesson, order], i) => {
      raw.prepare(`INSERT INTO words (english, persian, level, lesson_name, order_index) VALUES (?, ?, ?, ?, ?)`)
        .run(en as string, fa as string, level as number, lesson as string, order as number);
      raw.prepare(`INSERT INTO word_questions (word_id, question_text, option_a, option_b, option_c, option_d, correct_option, question_style)
                   VALUES (?, ?, 'a', 'b', 'c', 'd', 'A', 'en_to_fa')`).run(i + 1, `Q-${en}`);
      // Most overdue = delta (so "most urgent first" and "book order" differ).
      const due = i === 4 ? "2999-01-01T00:00:00.000Z" : i === 3 ? "2020-01-01T00:00:00.000Z" : "2024-01-0" + (i + 1) + "T00:00:00.000Z";
      raw.prepare(`INSERT INTO user_words_sm2 (user_id, word_id, next_review_date, card_state) VALUES (1, ?, ?, 2)`).run(i + 1, due);
    });
  });

  it("menu offers urgent-first, book order, by lesson and by level, with plain explanations", async () => {
    await handleLeitnerCallback(env, cb("lrl:pick"));
    const menu = sent().at(-1)!;
    const text = String(menu.body.text);
    expect(text).toContain("4"); // 4 due words
    expect(text).toContain("بر اساس درس");
    const datas = buttons(menu).map((b) => b.callback_data);
    expect(datas).toEqual(expect.arrayContaining(["lnx:review", "lnx:reviewB", "lrl:lp:0", "lrl:1", "lrl:2"]));
  });

  it("lesson list shows only lessons with due words and their due counts", async () => {
    await handleLeitnerCallback(env, cb("lrl:lp:0"));
    const list = buttons(sent().at(-1)!);
    expect(list.find((b) => b.text.startsWith("Lesson A"))?.text).toBe("Lesson A (2)");
    expect(list.find((b) => b.text.startsWith("Lesson B"))?.text).toBe("Lesson B (2)");
    expect(list.map((b) => b.callback_data)).toContain("lrl:pick"); // back to the options
  });

  it("reviewing one lesson only asks that lesson's due words", async () => {
    await handleLeitnerCallback(env, cb("lrl:lp:0"));
    const lessonB = buttons(sent().at(-1)!).find((b) => b.text.startsWith("Lesson B"))!;
    await handleLeitnerCallback(env, cb(lessonB.callback_data));
    const q = sent().at(-1)!;
    expect(String(q.body.text)).toContain("Q-delta"); // most overdue in lesson B
    const answer = buttons(q).find((b) => b.callback_data.startsWith("l:"))!;
    expect(answer.callback_data).toMatch(/^l:\d+:A:revL:\d+$/);
  });

  it("answer → rate keeps the lesson filter for the next question", async () => {
    // Lesson B, word "cloud"/"delta". revL id = MIN due word id of the group = 3.
    await handleLeitnerCallback(env, cb("lrl:ls:3"));
    let q = sent().at(-1)!;
    expect(String(q.body.text)).toContain("Q-delta");
    await handleLeitnerCallback(env, cb(buttons(q)[0].callback_data, 50)); // option A (correct)
    const rate = tg.calls.filter((c) => c.body.reply_markup).at(-1)!;
    const good = buttons(rate).find((b) => b.callback_data.startsWith("lr:"))!;
    expect(good.callback_data).toMatch(/:revL:3$/);
    await handleLeitnerCallback(env, cb(good.callback_data, 51));
    q = sent().at(-1)!;
    expect(String(q.body.text)).toContain("Q-cloud"); // still lesson B, never lesson A
    // Wrong + "Again" on the last word of the lesson: it comes back (still lesson B).
    await handleLeitnerCallback(env, cb(buttons(q)[1].callback_data, 52));
    const rate2 = tg.calls.filter((c) => c.body.reply_markup).at(-1)!;
    const again = buttons(rate2).find((b) => /^lr:\d+:1:/.test(b.callback_data))!;
    await handleLeitnerCallback(env, cb(again.callback_data, 53));
    expect(String(sent().at(-1)!.body.text)).toContain("Q-cloud");
  });

  it("book order sends a word rated 'Again' to the back of the queue", async () => {
    await handleLeitnerCallback(env, cb("lnx:reviewB"));
    const q = sent().at(-1)!;
    expect(String(q.body.text)).toContain("Q-apple");
    await handleLeitnerCallback(env, cb(buttons(q)[1].callback_data, 60)); // wrong answer
    const rate = tg.calls.filter((c) => c.body.reply_markup).at(-1)!;
    const again = buttons(rate).find((b) => /^lr:\d+:1:/.test(b.callback_data))!;
    expect(again).toBeTruthy();
    await handleLeitnerCallback(env, cb(again.callback_data, 61));
    expect(String(sent().at(-1)!.body.text)).toContain("Q-bread");
  });

  it("book order starts from the first word of the book, not the most overdue", async () => {
    await handleLeitnerCallback(env, cb("lnx:reviewB"));
    expect(String(sent().at(-1)!.body.text)).toContain("Q-apple");
    await handleLeitnerCallback(env, cb("lnx:review"));
    expect(String(sent().at(-1)!.body.text)).toContain("Q-delta");
  });

  it("finishing a lesson review offers the remaining review words", async () => {
    raw.exec(`UPDATE user_words_sm2 SET next_review_date = '2999-01-01T00:00:00.000Z' WHERE word_id IN (1, 2)`);
    await handleLeitnerCallback(env, cb("lnx:revL:1"));
    const done = sent().at(-1)!;
    expect(String(done.body.text)).toContain("Lesson A");
    expect(buttons(done).map((b) => b.callback_data)).toContain("lrl:pick");
  });
});

describe("reading exam: all questions at once", () => {
  beforeEach(() => {
    raw.exec(`INSERT INTO reading_texts (title, body_en) VALUES ('My <Text>', 'Paragraph one & more.\n\nParagraph two.')`);
    for (const [i, correct] of [[1, "A"], [2, "B"], [3, "C"]] as const) {
      raw.prepare(`INSERT INTO text_questions (text_id, question_text, option_a, option_b, option_c, option_d, correct_option)
                   VALUES (1, ?, 'o1', 'o2', 'o3', 'o4', ?)`).run(`RQ${i}`, correct);
    }
  });

  async function startExam() {
    await handleReadingTextChosen(env, cb("rt:start_1"));
    const msgs = sent();
    const questions = msgs.filter((m) => String(m.body.text).includes("سوال "));
    const controls = msgs.at(-1)!;
    return { msgs, questions, controls };
  }

  it("sends the passage (escaped), every question, then the finish button", async () => {
    const { msgs, questions, controls } = await startExam();
    expect(String(msgs[0].body.text)).toContain("My &lt;Text&gt;");
    expect(String(msgs[0].body.text)).toContain("Paragraph one &amp; more.");
    expect(questions).toHaveLength(3);
    expect(String(questions[0].body.text)).toContain("سوال 1 از 3");
    expect(buttons(controls).map((b) => b.callback_data)).toEqual(["ra:1:0:FIN", "ra:1:0:CANCEL"]);
  });

  it("answers can be given in any order and changed; finish asks about blanks, then grades", async () => {
    const { questions } = await startExam();
    const qid = (m: TgCall) => Number(buttons(m)[0].callback_data.split(":")[2]);
    const correctOf = (id: number) =>
      (raw.prepare(`SELECT correct_option AS c FROM text_questions WHERE id = ?`).get(id) as { c: string }).c;
    const wrongOf = (id: number) => (correctOf(id) === "D" ? "A" : "D");

    // Answer the LAST question first, wrong, then change it to correct.
    const last = qid(questions[2]);
    await handleReadingAnswerCallback(env, cb(`ra:1:${last}:${wrongOf(last)}`, 42));
    const edit = tg.calls.at(-1)!;
    expect(edit.method).toBe("editMessageText");
    expect(String(edit.body.text)).toContain("جوابت");
    await handleReadingAnswerCallback(env, cb(`ra:1:${last}:${correctOf(last)}`, 42));
    // First question: wrong. Middle question: left blank.
    const first = qid(questions[0]);
    await handleReadingAnswerCallback(env, cb(`ra:1:${first}:${wrongOf(first)}`, 40));

    // Finish → warned that question 2 is blank.
    await handleReadingAnswerCallback(env, cb("ra:1:0:FIN", 99));
    const warn = tg.calls.at(-1)!;
    expect(String(warn.body.text)).toContain("سوال 2");
    expect(buttons(warn).map((b) => b.callback_data)).toEqual(["ra:1:0:BACK", "ra:1:0:FINC"]);

    // Go back, then finish anyway.
    await handleReadingAnswerCallback(env, cb("ra:1:0:BACK", 99));
    await handleReadingAnswerCallback(env, cb("ra:1:0:FINC", 99));

    const session = raw.prepare(`SELECT status, num_correct FROM reading_sessions WHERE id = 1`).get() as { status: string; num_correct: number };
    expect(session).toEqual({ status: "completed", num_correct: 1 });
    const result = sent().find((m) => String(m.body.text).includes("نتیجه‌ی تست درک مطلب"))!;
    expect(String(result.body.text)).toMatch(/درست: <b>1<\/b> از <b>3<\/b>/);
    expect(String(result.body.text)).toContain("غلط: <b>1</b>");
    expect(String(result.body.text)).toContain("بدون پاسخ: <b>1</b>");
    expect(sent().some((m) => String(m.body.text).includes("پاسخنامه"))).toBe(true);

    // After finishing, answer buttons no longer change anything.
    await handleReadingAnswerCallback(env, cb(`ra:1:${first}:${correctOf(first)}`, 40));
    const after = raw.prepare(`SELECT num_correct FROM reading_sessions WHERE id = 1`).get() as { num_correct: number };
    expect(after.num_correct).toBe(1);
    const unanswered = raw.prepare(`SELECT COUNT(*) AS n FROM user_text_question_history WHERE answered_at IS NULL`).get() as { n: number };
    expect(unanswered.n).toBe(0);
  });

  it("a session from the old one-by-one flow gets its remaining questions on the next answer", async () => {
    raw.exec(`INSERT INTO reading_sessions (user_id, text_id, status, num_questions, started_at) VALUES (1, 1, 'in_progress', 3, datetime('now'))`);
    raw.exec(`INSERT INTO user_text_question_history (user_id, text_id, question_id, reading_session_id, shown_at) VALUES (1, 1, 2, 1, datetime('now'))`);
    await handleReadingAnswerCallback(env, cb("ra:1:2:B", 7));
    const questions = sent().filter((m) => String(m.body.text).includes("سوال "));
    expect(questions).toHaveLength(2);
    expect(buttons(sent().at(-1)!).map((b) => b.callback_data)).toContain("ra:1:0:FIN");
  });
});

describe("helpers", () => {
  it("lesson modes never leak a fake level", async () => {
    const { getLevelFromMode, parseMode, isReviewModeType } = await import("../leitner/utils");
    expect(getLevelFromMode("newL:123")).toBeUndefined();
    expect(getLevelFromMode("revL:42")).toBeUndefined();
    expect(getLevelFromMode("review3")).toBe(3);
    expect(parseMode("revL:42")).toBe("revL:42");
    expect(parseMode("reviewB")).toBe("reviewB");
    expect(parseMode("revL:abc")).toBe("review");
    expect(isReviewModeType("revL:42")).toBe(true);
  });

  it("long passages are split on paragraph boundaries under the size limit", async () => {
    const { splitPassage } = await import("../reading");
    const para = "word ".repeat(150).trim(); // ~750 chars
    const body = Array.from({ length: 10 }, () => para).join("\n\n");
    const pieces = splitPassage(body, 3500);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => p.length <= 3500)).toBe(true);
    expect(pieces.join("\n\n")).toBe(body);
    expect(splitPassage("   ")).toEqual([]);
  });
});
