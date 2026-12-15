/**
 * A session with no provider behind it, for tests that drive the real engine
 * manager. A prompt stays open until the test ends the turn or the session is
 * aborted, the way a real one stays open for a model turn.
 */

export class HeldSession {
	readonly prompts: string[] = [];
	readonly messages: unknown[] = [];
	private open: Array<() => void> = [];

	prompt(text: string): Promise<void> {
		this.prompts.push(text);
		return new Promise<void>((resolve) => this.open.push(resolve));
	}

	/** End the oldest open turn. */
	end(): void {
		this.open.shift()?.();
	}

	release(): void {
		for (const resolve of this.open.splice(0)) resolve();
	}

	subscribe(): () => void {
		return () => {};
	}

	async bindExtensions(): Promise<void> {}

	async abort(): Promise<void> {
		this.release();
	}

	dispose(): void {}
}
