/**
 * `make`, run on the first call and shared by every later one. A run that rejects is not kept, so
 * the next call runs `make` afresh.
 */
export function once<T>(make: () => Promise<T>): () => Promise<T> {
	let made: Promise<T> | undefined;
	return () => {
		if (!made) {
			const attempt = make();
			made = attempt;
			attempt.catch(() => {
				if (made === attempt) made = undefined;
			});
		}
		return made;
	};
}
