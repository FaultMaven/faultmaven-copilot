/**
 * A conversation keeps its older messages (faultmaven#3689): in whatever order a turn of the user's own, a read of
 * the messages, the stored copy and a removal land, the store ends with one unbroken stretch of the server's
 * conversation, each row once and in its order. It begins at the server's first row, or, while a copy that was cut
 * for length is held, at the first row of that copy. Over the real store, merge, turn commit and cap; the server is a model.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useAppStore, debouncedPersist } from '@faultmaven/copilot-ui/lib/state/store';
import * as api from '@faultmaven/copilot-ui/lib/api';
import { applyTurnResponse, type TurnRowIds } from '@faultmaven/copilot-ui/lib/state/turn-items';
import { isCommittedMessage, MemoryManager } from '@faultmaven/copilot-ui/lib/utils/memory-manager';
import type { OptimisticConversationItem } from '@faultmaven/copilot-ui/lib/optimistic';

vi.mock('@faultmaven/copilot-ui/lib/api', () => ({ getCaseConversation: vi.fn(), getUserCases: vi.fn(), getCase: vi.fn(), DEFAULT_CASE_LIST_LIMIT: 100 }));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const CASE = 'case-1';
type Role = 'user' | 'assistant' | 'system';
interface ServerRow { message_id: string; role: Role; content: string; turn_number: number; created_at: string }

/** The server: rows in the order of their time, and turns numbered as it numbers them. */
class Server {
  rows: ServerRow[] = [];
  turn = 0;
  /** Rows it cannot read: counted, and left out of its answers. */
  unreadable = new Set<string>();
  private clock = 0;
  private minted = 0;
  now = () => ++this.clock;
  add(role: Role, turn: number, at = this.now(), content?: string): void {
    const id = `m${++this.minted}`;
    const row = { message_id: id, role, content: content ?? `text of ${id}`, turn_number: turn, created_at: new Date(at * 1000).toISOString() };
    const after = this.rows.findIndex((other) => other.created_at > row.created_at);
    this.rows.splice(after === -1 ? this.rows.length : after, 0, row);
  }
  /** A turn: its question has the time it was asked at, its answer the time it is stored at. */
  exchange(at = this.now(), question?: string): number {
    this.turn++;
    this.add('user', this.turn, at, question);
    this.add('assistant', this.turn);
    return this.turn;
  }
  ids = () => this.rows.filter((row) => row.content.trim() !== '' && !this.unreadable.has(row.message_id)).map((row) => row.message_id);
}

interface Request { offset: number; early: ServerRow[]; answer: (rows: ServerRow[]) => void }
interface Sent { ids: TurnRowIds; at: number; question: string; committed: number | null }

/** One page of the browser: the store, what is stored beside it, and what is on its way. */
class Page {
  requests: Request[] = [];
  asked: number[] = [];
  /** What an answer did to the start of the conversation that it must not. */
  wrong: string[] = [];
  stored: string | null = null;
  sent: Sent | null = null;
  private turns = 0;
  constructor(readonly server: Server, private readonly cap = 500) {
    vi.mocked(api.getCaseConversation).mockImplementation(((_id: string, { offset = 0 } = {}) => new Promise((resolve) => {
      this.asked.push(offset);
      this.requests.push({ offset, early: [...server.rows], answer: (rows) => resolve({ messages: rows.slice(offset).filter((row) => !server.unreadable.has(row.message_id)) }) });
    })) as never);
  }
  rows = (): OptimisticConversationItem[] => useAppStore.getState().conversations[CASE] ?? [];
  put = (rows: OptimisticConversationItem[]) => useAppStore.setState({ conversations: { [CASE]: rows } });
  ask = (): void => { void useAppStore.getState().fetchConversationDelta(CASE); };
  /** The oldest request is answered: with what the server had when it was asked (`early`), or has now. */
  async land(early = false): Promise<void> {
    const request = this.requests.shift();
    const answer = early ? request?.early : [...this.server.rows];
    const start = this.rows().find((row) => row.position !== undefined);
    request?.answer(answer!);
    for (let i = 0; i < 12; i++) await Promise.resolve();
    const now = this.rows().find((row) => row.position !== undefined);
    // A cut copy keeps its start; with no row that has a place, the conversation is read whole.
    const due = start?.position ? start.id : start ? now?.id : answer?.find((row) => row.content.trim() !== '')?.message_id;
    if (now && now.id !== due) this.wrong.push(`starts at ${now.id}, not ${due}`);
  }
  send(): void {
    if (this.sent) return;
    const n = ++this.turns;
    const ids = { user: `opt_msg_q${n}`, assistant: `opt_msg_a${n}`, presentAtSend: new Set(this.rows().map((row) => row.id)) };
    const turn_number = Math.max(0, ...this.rows().map((row) => row.turn_number ?? 0)) + 1;
    const row = { timestamp: 'local', turn_number, optimistic: true };
    this.sent = { ids, at: this.server.now(), question: `own question ${n}`, committed: null };
    this.put([...this.rows(), { ...row, id: ids.user, question: this.sent.question, response: '' }, { ...row, id: ids.assistant, question: '', response: '', loading: true }]);
  }
  commit(): void {
    if (this.sent && this.sent.committed === null) this.sent.committed = this.server.exchange(this.sent.at, this.sent.question);
  }
  answer(): void {
    this.commit();
    if (!this.sent) return;
    this.put(applyTurnResponse(this.rows(), this.sent.ids, { turn_number: this.sent.committed, agent_response: 'own answer' } as never));
    this.sent = null;
  }
  fail(): void {
    const ids = this.sent?.ids;
    this.put(this.rows().map((row) => (row.id === ids?.assistant ? { ...row, response: 'Failed.', optimistic: false, loading: false, failed: true, error: true } : row)));
    this.sent = null;
  }
  store(): void {
    this.stored = JSON.stringify(new MemoryManager({ maxMessagesPerConversation: this.cap }).sanitizeAndCapForPersistence({ [CASE]: this.rows() }, CASE)[CASE] ?? []);
  }
  /** As `useDataRecovery`: the stored copy, and after it what is in no save. */
  hydrate(copy = this.stored): void {
    this.put([...JSON.parse(copy ?? '[]'), ...this.rows().filter((row) => !isCommittedMessage(row))]);
  }
  /** The same of a copy that a build stored before rows had a position. */
  hydrateOld = (): void => this.hydrate(JSON.stringify(JSON.parse(this.stored ?? '[]'), (key, value) => (key === 'position' ? undefined : value)));
  /** As `forgetArchived`. */
  remove = (): void => this.put(this.rows().filter((row) => !isCommittedMessage(row)));
  /** Everything on its way lands, and the case is opened once more. */
  async openAgain(): Promise<void> {
    this.answer();
    while (this.requests.length > 0) await this.land();
    this.ask();
    while (this.requests.length > 0) await this.land();
  }
  /** What the panel holds of the server's conversation, by id. */
  held = () => this.rows().filter(isCommittedMessage).map((row) => row.id);
}

/** A page with `held` of the server's rows stored and in memory, which then has `now`; `first`: the case was opened with a message. */
async function page(held: number, now: number, cap?: number, first = false): Promise<Page> {
  useAppStore.setState({ conversations: {} });
  const server = new Server();
  if (first) server.add('user', 1, undefined, 'the case was opened with this');
  const it = new Page(server, cap);
  while (server.rows.length < held) server.exchange();
  if (held > 0) { it.ask(); await it.land(); }
  it.store();
  useAppStore.setState({ conversations: {} });
  it.hydrate();
  while (server.rows.length < now) server.exchange();
  it.asked = [];
  return it;
}

beforeEach(() => { vi.clearAllMocks(); useAppStore.setState({ activeCaseId: null, activeCase: null, conversations: {} }); });
afterEach(() => debouncedPersist.cancel());

const orders = <T,>(items: T[]): T[][] => (items.length < 2 ? [items] : items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])));

describe('every order of a turn, a read, a removal, the stored copy and a second request', () => {
  const STEPS = {
    answered: (p: Page) => p.answer(),
    lands: (p: Page) => p.land(),
    'lands as it was asked': (p: Page) => p.land(true),
    removed: (p: Page) => p.remove(),
    hydrated: (p: Page) => p.hydrate(),
    'asked again': (p: Page) => p.ask(),
    'hydrated without positions': (p: Page) => p.hydrateOld(),
  };
  const ways = (['lands', 'lands as it was asked'] as const).flatMap((land) => (['hydrated', 'hydrated without positions'] as const).flatMap((hydrated) =>
    orders<keyof typeof STEPS>(['answered', land, 'removed', hydrated, 'asked again'])));

  it.each([
    ['nothing stored', 0, 8, undefined, 0, false],
    ['the first four of eight stored', 4, 8, undefined, 0, false],
    ['the same, and opened before the stored copy is read', 4, 8, undefined, 0, true],
    ['the last four of eight stored, of ten', 8, 10, 4, 4, false],
    ['the same, and opened before the stored copy is read, as the host does', 8, 10, 4, 4, true],
  ])('%s: whole, once and in order at the next opening', async (_what, held, now, cap, from, late) => {
    const broken: string[] = [];
    for (const way of ways) {
      const p = await page(held, now, cap);
      if (late) p.put([]);
      p.ask();
      p.send();
      for (const step of way) await STEPS[step](p);
      await p.openAgain();
      const all = p.server.ids();
      const start = all.indexOf(p.held()[0]);
      if (start < 0 || start > from || String(p.held()) !== String(all.slice(start)) || p.wrong.length > 0) broken.push(`${way.join(', ')}: ${p.held()} ${p.wrong}`);
    }
    expect(broken).toEqual([]);
  });
});

describe('random orders, longer, with notices, empty rows, failed turns and other windows', () => {
  /** mulberry32: the same orders in every run. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const STEPS: Record<string, (p: Page) => void | Promise<void>> = {
    ask: (p) => p.ask(), land: (p) => p.land(), 'land early': (p) => p.land(true), send: (p) => p.send(), commit: (p) => p.commit(),
    answer: (p) => p.answer(), fail: (p) => p.fail(), store: (p) => p.store(), hydrate: (p) => p.hydrate(), 'hydrate old': (p) => p.hydrateOld(), remove: (p) => p.remove(),
    notice: (p) => p.server.add('system', p.server.turn), empty: (p) => p.server.add('user', p.server.turn, undefined, '  '), 'another window': (p) => { p.server.exchange(); },
  };

  it.each([['uncut', undefined, false], ['stored cut to six', 6, false], ['stored cut to six, of a case opened with a message', 6, true]])('%s: whole, once and in order at the next opening', async (_what, cap, first) => {
    const names = Object.keys(STEPS);
    const broken: string[] = [];
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const pick = (n: number) => Math.floor(next() * n);
      const p = await page([0, 2, 6, 10][pick(4)], [0, 10][pick(2)], cap, first);
      if (pick(3) === 0) p.put([]); // the host opens the case before the stored copy is read
      const way = Array.from({ length: 4 + pick(12) }, () => names[pick(names.length)]);
      for (const step of way) await STEPS[step](p);
      await p.openAgain();
      const all = p.server.ids();
      const start = all.indexOf(p.held()[0]);
      const whole = String(p.held()) === String(all.slice(start)) && (cap ? start >= 0 : start === 0);
      if ((!whole && all.length > 0) || p.wrong.length > 0) broken.push(`seed ${seed}: ${way.join(', ')}: ${p.held()} of ${all} ${p.wrong}`);
    }
    expect(broken).toEqual([]);
  });
});

describe('by name', () => {
  const rowsOf = (p: Page) => p.rows().map((row) => row.question || row.response || row.notice);

  it('a conversation stored without its start asks only for what is new, and its start does not come back', async () => {
    const p = await page(600, 604, 500);
    expect(p.held()).toEqual(p.server.ids().slice(100, 600));
    for (let openings = 0; openings < 3; openings++) {
      p.ask();
      await p.land();
      expect(p.held()).toEqual(p.server.ids().slice(100));
    }
    expect(p.asked).toEqual([599, 603, 603]);
  });

  it('an own turn is read back at the next opening, in its one request, and keeps what only the reply said', async () => {
    const p = await page(8, 8);
    p.send();
    p.put(p.rows().map((row) => (row.question === 'own question 1' ? { ...row, question: 'Submitted data for analysis', attachments: [{ filename: 'disk.log' }] as never } : row)));
    p.sent!.question = 'Analyze the attached data.'; // the server's words for an upload without a question
    p.commit();
    const reply = { turn_number: 5, agent_response: 'It is the disk.', investigation_turn: 4, suggested_actions: [{ type: 'DECIDE', label: 'Go on' }],
      sources: [{ type: 'knowledge_base', content: 'Rotate logs.', new_this_turn: true }] };
    p.put(applyTurnResponse(p.rows(), p.sent!.ids, reply as never));
    p.sent = null;
    const before = p.rows().slice(-2);
    for (let openings = 0; openings < 3; openings++) { p.ask(); await p.land(); }

    expect(p.asked).toEqual([7, 9, 9]);
    expect(p.held()).toEqual(p.server.ids());
    const [question, answer] = p.rows().slice(-2);
    expect(question).toMatchObject({ question: 'Analyze the attached data.', attachments: before[0].attachments, timestamp: 'local' });
    expect(answer).toMatchObject({ suggestedActions: before[1].suggestedActions, sources: before[1].sources, timestamp: 'local' });
    expect(before[1].suggestedActions).toHaveLength(1);
    expect(before[1].sources).toHaveLength(1);
  });

  it('an opening that brings nothing new changes nothing, so there is nothing to save', async () => {
    const p = await page(8, 8);
    const before = useAppStore.getState().conversations;
    p.ask();
    await p.land();
    expect(p.asked).toEqual([7]);
    expect(useAppStore.getState().conversations).toBe(before);
  });

  it('a notice and an empty row in an own turn: the notice follows the turn, the empty row is counted and not shown', async () => {
    const p = await page(4, 4);
    p.send();
    p.answer();
    p.server.add('system', 3, undefined, '');
    p.server.add('system', 3);
    await p.openAgain();
    await p.openAgain();
    expect(p.held()).toEqual(p.server.ids());
    expect(p.rows().map((row) => row.position)).toEqual([0, 1, 2, 3, 4, 5, 7]);
    expect(p.asked).toEqual([3, 7]);
  });

  it('a question that the server has in front of a notice already read', async () => {
    const p = await page(4, 4);
    p.send();
    p.server.add('system', 2);
    p.ask();
    await p.land(); // the notice, while the question is being answered
    p.answer();
    expect(p.held().slice(-3)).toEqual(['m5', 'opt_msg_q1', 'opt_msg_a1']);
    await p.openAgain();
    expect(p.server.ids()).toEqual(['m1', 'm2', 'm3', 'm4', 'm6', 'm5', 'm7']);
    expect(p.held()).toEqual(p.server.ids());
    expect(p.asked).toEqual([3, 4, 0]);
  });

  it('a copy that came in under the own turn gives it its place, in front of what came after it', async () => {
    const p = await page(4, 4);
    p.send();
    p.commit();
    p.server.add('system', 3);
    p.ask();
    await p.land();
    p.answer();
    expect(p.held()).toEqual(p.server.ids());
    expect(p.rows().map((row) => row.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('a copy stored by another tab, with a turn of its own not read back there', async () => {
    const p = await page(4, 4);
    p.send();
    p.answer();
    p.store();
    p.remove();
    p.server.exchange();
    p.hydrate();
    expect(p.held().slice(-2)).toEqual(['opt_msg_q1', 'opt_msg_a1']);
    p.ask();
    await p.land();
    expect(p.held()).toEqual(p.server.ids());
    expect(p.asked).toEqual([3]);
  });

  it('a question answered while the panel saw an error, and asked again: twice, as the server has it', async () => {
    const p = await page(4, 4);
    p.send();
    const { ids } = p.sent!;
    p.commit();
    p.fail();
    const again = p.server.exchange(undefined, 'own question 1');
    p.put(applyTurnResponse(p.rows(), ids, { turn_number: again, agent_response: 'own answer' } as never));
    await p.openAgain();
    expect(p.held()).toEqual(p.server.ids());
    expect(rowsOf(p).filter((text) => text === 'own question 1')).toHaveLength(2);
  });

  it('a failed question sent again after a turn from another window: its turn stands where the server has it', async () => {
    const p = await page(4, 4);
    p.send();
    const { ids } = p.sent!;
    p.fail();
    p.server.exchange();
    p.ask();
    await p.land();
    expect(p.rows().map((row) => row.id).slice(4)).toEqual([ids.user, ids.assistant, 'm5', 'm6']);
    p.put(applyTurnResponse(p.rows(), ids, { turn_number: p.server.exchange(), agent_response: 'own answer' } as never));
    expect(p.held().slice(4)).toEqual(['m5', 'm6', ids.user, ids.assistant]);
  });

  it('a case opened with a first message, whose first turn has the same number: nothing of the server is lost, and the own question keeps its words', async () => {
    const p = await page(0, 0);
    p.server.add('user', 1, undefined, 'the case was opened with this');
    p.ask();
    p.send();
    p.answer();
    await p.land();
    expect(rowsOf(p)).toEqual(['the case was opened with this', 'own question 1', p.server.rows[2].content]);
    expect(p.held()).toEqual(p.server.ids());
  });

  it('the same, and the server has the question in other words: it shows twice, and the last answer stays the server\'s', async () => {
    const p = await page(0, 0);
    p.server.add('user', 1, undefined, 'the case was opened with this');
    p.ask();
    p.send();
    p.sent!.question = 'in other words';
    p.answer();
    for (let openings = 0; openings < 3; openings++) {
      await p.land();
      expect(p.held()).toEqual(['m1', 'm2', 'opt_msg_q1', 'm3']);
      p.ask();
    }
    await p.land();
    p.server.exchange();
    await p.openAgain();
    expect(p.held()).toEqual(['m1', 'm2', 'opt_msg_q1', 'm3', 'm4', 'm5']);
  });

  it('an own answer that the server cannot read stands in front of the next turn, and not at the end', async () => {
    const p = await page(4, 4);
    p.send();
    p.answer();
    p.server.unreadable.add('m6');
    p.server.exchange();
    for (let openings = 0; openings < 3; openings++) {
      await p.openAgain();
      expect(p.held()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'opt_msg_a1', 'm7', 'm8']);
    }
  });

  it.each([
    ['four messages have come since', 604],
    ['nothing has come since', 600],
  ])('a copy of 500 stored before rows had a position does not grow back; a shorter one that lost its start has it again: %s', async (_what, now) => {
    const p = await page(600, now, 500);
    p.hydrateOld();
    for (let openings = 0; openings < 2; openings++) {
      p.ask();
      await p.land();
      expect(p.held()).toEqual(p.server.ids().slice(100));
    }
    p.put(p.rows().slice(200).map((row) => ({ ...row, position: undefined })));
    p.ask();
    await p.land();
    expect(p.held()).toEqual(p.server.ids());
    expect(p.asked).toEqual([0, now - 1, 0]);
  });

  it('a cut copy keeps its start when the server has a row in front of it by now', async () => {
    const p = await page(8, 8, 4);
    expect(p.held()).toEqual(['m5', 'm6', 'm7', 'm8']);
    p.server.exchange(0.5); // a question asked before all of them, answered after
    await p.openAgain();
    expect(p.server.ids()[0]).toBe('m9');
    expect(p.held()).toEqual(['m5', 'm6', 'm7', 'm8', 'm10']);
    expect(p.asked).toEqual([7, 0]);
  });

  it('a cut copy read under a request that is older than all of it keeps its start', async () => {
    const p = await page(4, 4, 4);
    p.put([]);
    p.ask();
    const copy = [5, 6, 7, 8].map((n) => ({ id: `m${n}`, [n % 2 ? 'question' : 'response']: `text of m${n}`, turn_number: Math.ceil(n / 2), position: n - 1, timestamp: '' }));
    while (p.server.rows.length < 8) p.server.exchange();
    p.hydrate(JSON.stringify(copy));
    await p.land(true);
    expect(p.held()).toEqual(['m5', 'm6', 'm7', 'm8']);
  });

  it('a conversation held from its first row takes what the server puts in front of it', async () => {
    const p = await page(0, 0);
    const at = p.server.now();
    p.server.add('system', 0);
    p.ask();
    await p.land();
    p.server.exchange(at);
    await p.openAgain();
    expect(p.held()).toEqual(['m2', 'm1', 'm3']);
    expect(p.held()).toEqual(p.server.ids());
  });

  it('a failed question over a copy stored before rows had a position stays behind the message it followed', async () => {
    const p = await page(6, 6);
    p.hydrateOld();
    p.put(p.rows().slice(2)); // its start was lost
    p.send();
    const { ids } = p.sent!;
    p.fail();
    p.server.exchange();
    for (let openings = 0; openings < 2; openings++) {
      p.ask();
      await p.land();
      expect(p.rows().map((row) => row.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', ids.user, ids.assistant, 'm7', 'm8']);
    }
  });
});
