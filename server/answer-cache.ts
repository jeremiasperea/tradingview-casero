// In-memory cache of answers already built, bounded by how many there are and by their total
// size (for price history: the number of bars). The oldest answers are dropped first.

export class AnswerCache<T> {
    private readonly entries = new Map<string, { value: T; size: number }>();
    private readonly maxEntries: number;
    private readonly maxSize: number;
    private total = 0;

    constructor(maxEntries: number, maxSize: number) {
        this.maxEntries = maxEntries;
        this.maxSize = maxSize;
    }

    /** Total size of what is kept. */
    get size(): number {
        return this.total;
    }

    keys(): IterableIterator<string> {
        return this.entries.keys();
    }

    get(id: string): T | undefined {
        return this.entries.get(id)?.value;
    }

    /** Keeps `value` as the newest answer; one larger than the whole limit is not kept. */
    set(id: string, value: T, size: number): void {
        this.delete(id);
        if (size > this.maxSize) return;
        this.entries.set(id, { value, size });
        this.total += size;
        for (const oldest of this.entries.keys()) {
            if (this.entries.size <= this.maxEntries && this.total <= this.maxSize) break;
            this.delete(oldest);
        }
    }

    delete(id: string): void {
        const entry = this.entries.get(id);
        if (!entry) return;
        this.entries.delete(id);
        this.total -= entry.size;
    }
}
