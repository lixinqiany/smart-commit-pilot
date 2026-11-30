// Keep input order and drain in-flight work before scratch files or processes are released.
export async function mapConcurrent<T, R>(items: readonly T[], limit: number,
    run: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const index = next++;
            try { results[index] = await run(items[index], index); }
            catch (error) { next = items.length; throw error; }
        }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    for (const outcome of await Promise.allSettled(workers)) {
        if (outcome.status === 'rejected') { throw outcome.reason; }
    }
    return results;
}
