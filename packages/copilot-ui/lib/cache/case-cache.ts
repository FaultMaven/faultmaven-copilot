
import { UserCase } from '../../types/case';
import { createLogger } from '../utils/logger';
import { ownedStorage, writingFor } from '../owned-storage';

const log = createLogger('CaseCacheManager');

interface CachedCaseList {
    /** Whose page it is: for any other account it is a miss. */
    owner: string;
    cases: UserCase[];
    /**
     * When this page was FETCHED from the server — not when the slot was last
     * written. The TTL runs from here: it bounds how long the page can hide a
     * change the user did not make (a case reassigned to or away from them,
     * fm#1898). A local edit of a row (a rename, a generated title) keeps it;
     * only `setCachedCases`, a fresh page, moves it (#325).
     */
    timestamp: number;
    version: number;
}

const CACHE_KEY = 'faultmaven_case_cache';
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Schema version of the persisted case rows.
 *
 * This cache is the only place a `UserCase` outlives the session, so it is the
 * only place a row written by an OLDER build can be read back by a newer one.
 * The TTL bounds staleness, not shape: a row five seconds old is served
 * whatever build wrote it.
 *
 * v1 (ADR-017 Phase 7a) is the first stamped version. Rows written before it
 * carry `organization_id` as the tenant and no `enterprise_id` at all, and are
 * DISCARDED rather than tolerated — a row whose tenant field has moved is not
 * a row this build can read, and reading it would put a case with no
 * enterprise into the sidebar with nothing to say so.
 *
 * v2 (ADR-020, fm#1898): the slot holds the cases the user DRIVES
 * (`access=write`), each naming its `driver_id`. A v1 slot holds every case
 * the user could read, with no driver, so serving it would put cases the user
 * cannot write back in the sidebar until the TTL ran out; it is discarded.
 *
 * v3 (fm#3681): the slot names its `owner`.
 *
 * Bump this whenever the persisted `UserCase` shape, or the query whose page
 * the slot holds, changes.
 */
export const CASE_CACHE_VERSION = 3;

export class CaseCacheManager {
    /**
     * Moves on every invalidation, a sign-out's included (`fence`, from both the
     * package's `signOutLocally` and the extension's auth teardown), and when
     * an expired or older-schema slot is discarded. A writer captures it when it STARTS (a list
     * fetch, before its request; an optimistic edit, before its read) and its
     * write is refused if the slot was invalidated since: otherwise a sidebar
     * fetch in flight across an invalidation (a case reassigned away, a sign-out)
     * lands afterwards and refills the slot with the page from before it.
     * In memory: one counter per JS context, which is what holds the requests.
     */
    private generation = 0;

    /**
     * Every storage operation on the slot runs here, one at a time, in the
     * order it was asked for (#330). A local edit is a read and then a write,
     * with an await between them; run unserialized, a fresh page could land
     * in that gap and the edit would write the older page back over it. In
     * the queue the edit's read and write are adjacent: a page that arrives
     * meanwhile is written after the edit, and an edit asked for after a page
     * applies to that page. A removal is queued too, so it cannot overtake a
     * write that passed its generation check and is still landing.
     *
     * Per JS context, like `generation`: it orders the writers of one panel.
     * Two contexts sharing one store (two extension windows) are not ordered
     * against each other; each still bounds the other's staleness by the TTL.
     *
     * Never enter the queue from inside a queued operation — it would wait on
     * itself. `readSlot` discards through `discardSlot`, not `invalidateCache`,
     * for that reason.
     */
    private queue: Promise<unknown> = Promise.resolve();

    private serialized<T>(op: () => Promise<T>): Promise<T> {
        const run = this.queue.then(op);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** The generation a writer captures at its start, to hand to `setCachedCases`. */
    currentGeneration(): number {
        return this.generation;
    }

    /**
     * Get cached cases if valid
     */
    async getCachedCases(): Promise<UserCase[] | null> {
        try {
            const cache = await this.serialized(() => this.readSlot());
            return cache ? cache.cases : null;
        } catch (error) {
            log.warn('Failed to read cache:', error);
            return null;
        }
    }

    /**
     * Store a page FRESH FROM THE SERVER, stamped with now as its fetch time —
     * unless the slot was invalidated after `generation` (captured by the
     * writer when it started); then the page is older than the invalidation and
     * is dropped. A local edit of the cached page goes through `editSlot`.
     */
    async setCachedCases(cases: UserCase[], generation: number): Promise<void> {
        await this.serialized(() => this.writeSlot(cases, Date.now(), generation));
    }

    /**
     * The slot if it is readable and within its TTL, else null (discarding a
     * slot that is neither). Throws what storage throws. Runs inside the queue.
     */
    private async readSlot(): Promise<CachedCaseList | null> {
        const stored = await ownedStorage.get([CACHE_KEY]);
        const cache = stored[CACHE_KEY] as CachedCaseList | undefined;

        if (!cache) {
            log.debug('Cache miss: No cache found');
            return null;
        }

        // Shape before staleness: a row from an older build is unreadable
        // whatever its age. An unstamped cache is pre-v1 by definition.
        if (cache.version !== CASE_CACHE_VERSION) {
            log.info('Cache miss: written by an older schema, discarding', {
                cachedVersion: cache.version,
                currentVersion: CASE_CACHE_VERSION
            });
            await this.discardSlot();
            return null;
        }

        if (cache.owner !== writingFor()) {
            log.info('Cache miss: another account\'s, discarding');
            await this.discardSlot();
            return null;
        }

        const now = Date.now();
        if (now - cache.timestamp > CACHE_TTL_MS) {
            log.debug('Cache miss: Expired', { age: now - cache.timestamp });
            // Clean up expired cache
            await this.discardSlot();
            return null;
        }

        log.debug('Cache hit', { count: cache.cases.length });
        return cache;
    }

    /**
     * The one write to the slot. `fetchedAt` is when the page came from the
     * server: now for a fresh page, the slot's own for a local edit.
     */
    private async writeSlot(cases: UserCase[], fetchedAt: number, generation: number): Promise<void> {
        if (generation !== this.generation) {
            log.debug('Cache write refused: invalidated since the writer started', {
                captured: generation,
                current: this.generation
            });
            return;
        }
        const owner = writingFor();
        if (!owner) return;
        try {
            const cache: CachedCaseList = {
                owner,
                cases,
                timestamp: fetchedAt,
                version: CASE_CACHE_VERSION
            };
            await ownedStorage.set({ [CACHE_KEY]: cache }, owner);
            log.debug('Cache updated', { count: cases.length, fetchedAt });
        } catch (error) {
            log.error('Failed to write cache:', error);
        }
    }

    /**
     * A local edit of the cached page: `edit` maps its rows to the new rows, or
     * to null for no change. The page keeps its fetch time — an edit changes a
     * row the user already knows about, and restarting the TTL for the whole
     * page would keep serving its membership, which only the server can
     * refresh (#325). The generation is captured when the edit is asked for,
     * so an edit queued or reading across an invalidation writes nothing; the
     * read and the write run as one queued operation, so no other write lands
     * between them (#330).
     */
    private async editSlot(edit: (cases: UserCase[]) => UserCase[] | null): Promise<boolean> {
        const generation = this.generation;
        return this.serialized(async () => {
            const cache = await this.readSlot();
            if (!cache) return false; // Nothing to edit: the next fetch reads the server
            const cases = edit(cache.cases);
            if (!cases) return false;
            await this.writeSlot(cases, cache.timestamp, generation);
            return true;
        });
    }

    /**
     * Invalidate/Clear cache
     */
    async invalidateCache(): Promise<void> {
        // Before the queue: a write asked for earlier and still queued, or one
        // that starts while the removal is pending, already belongs to the old
        // generation and is refused when its turn comes.
        this.generation++;
        await this.serialized(() => this.removeSlot());
    }

    /**
     * Sign-out's invalidation: synchronous, and never waits on the queue.
     *
     * The generation moves at once, so no fetch or edit that started for the
     * departing user can write the slot again — this, not the removal, is the
     * fence. The removal is queued behind any write already landing, and not
     * awaited: a teardown must reach its sign-out broadcast even if a storage
     * call never settles (`clearAllAuthData` never rejects, and is not allowed
     * to hang either). A read in this context queues behind the removal, so it
     * still never sees the departing user's page; the package sign-out's
     * `purgeOwnedStorage` removes the key as well.
     */
    fence(): void {
        this.discard();
    }

    /**
     * `invalidateCache` without waiting on the queue, for a caller that must
     * not be held back by storage: the generation moves at once, so no page
     * fetched before this can be stored, and the removal is queued, so a read
     * asked for after it still never sees the dropped page. A case write that
     * failed discards this way (`caseWrite`, #387): its failure reaches the
     * caller even if a storage call never settles.
     */
    discard(): void {
        this.generation++;
        void this.serialized(() => this.removeSlot());
    }

    /** Take one case out of `owner`'s page, also with nobody claimed for. A list asked for before can still have it: it is not stored. */
    async forgetCase(caseId: string, owner: string): Promise<void> {
        this.generation++;
        await this.serialized(() => ownedStorage.change(CACHE_KEY, (held) => {
            const slot = held as CachedCaseList | undefined;
            return slot?.owner === owner && slot.cases.some((row) => row.case_id === caseId)
                ? { ...slot, cases: slot.cases.filter((row) => row.case_id !== caseId) } : held;
        }, owner));
    }

    /** `invalidateCache` from inside the queue, which must not wait on itself. */
    private async discardSlot(): Promise<void> {
        this.generation++;
        await this.removeSlot();
    }

    private async removeSlot(): Promise<void> {
        try {
            await ownedStorage.remove([CACHE_KEY]);
            log.debug('Cache invalidated');
        } catch (error) {
            log.error('Failed to invalidate cache:', error);
        }
    }

    /**
     * Optimistically update a specific case in the cache. A local edit: the
     * page keeps its fetch time.
     */
    async updateOptimisticCase(caseId: string, changes: Partial<UserCase>): Promise<void> {
        try {
            const updated = await this.editSlot(cases => {
                const index = cases.findIndex(c => c.case_id === caseId);
                if (index === -1) return null;
                const next = [...cases];
                next[index] = { ...cases[index], ...changes };
                return next;
            });
            if (updated) log.debug('Optimistic cache update', { caseId, changes });
        } catch (error) {
            log.warn('Failed to optimistically update cache:', error);
        }
    }
}

export const caseCacheManager = new CaseCacheManager();
