import { App, TFile } from 'obsidian';
import {
	ApplyReceipt,
	PipelineRule,
	ReceiptEdit,
	ReceiptEntry,
	VaultHit,
	entryEdits,
	hashText,
	replayEdits,
	reverseSteps
} from './types';
import { RuleStep, runRules } from './vault-ruleset';
import { frontmatterOffset } from './vault-scan';

export interface ApplyOutcome {
	changed: number;
	matches: number;
	skipped: { path: string; reason: string }[];
	failed: { path: string; error: string }[];
	snapshotMs: number;
	writeMs: number;
}

export interface ApplyRequest {
	hits: VaultHit[];
	// One rule for a typed pattern, several for a ruleset. Either way each file
	// is written once and the run leaves one receipt.
	rules: PipelineRule[];
	skipFrontmatter: boolean;
	// Persists the receipt. Called once, before any file is written, so an undo
	// exists for every write that follows.
	saveReceipt: (receipt: ApplyReceipt) => Promise<void>;
	// Writing 5,840 files measured 15.6s, so the caller needs to be able to
	// show movement rather than a dialog that looks hung.
	onProgress?: (done: number, total: number) => Promise<void>;
}

// Builds the reversal for one file. Returns null when replaying the per-match
// edits does not reproduce the text that will actually be written — group
// references the preview path does not model would land there — and the caller
// falls back to storing the whole file.
export function buildEdits(steps: RuleStep[], offset: number): ReceiptEdit[][] | null {
	const lists: ReceiptEdit[][] = [];
	for (const step of steps) {
		const edits = step.matches.map(m => ({
			index: m.index,
			before: m.match,
			after: m.replacement
		}));
		if (replayEdits(step.before, edits) !== step.after) return null;
		if (edits.length === 0) continue;
		lists.push(edits.map(edit => ({ ...edit, index: edit.index + offset })));
	}
	return lists;
}

// Replaces in the selected files. Reads every file again first: a file edited
// between the scan and now would otherwise be rewritten against stale matches.
export async function applyVaultReplace(app: App, req: ApplyRequest): Promise<ApplyOutcome> {
	const skipped: { path: string; reason: string }[] = [];
	const failed: { path: string; error: string }[] = [];
	const entries: ReceiptEntry[] = [];
	const writes: { file: TFile; before: string; after: string }[] = [];

	const snapshotStart = performance.now();
	for (const hit of req.hits) {
		const file = app.vault.getFileByPath(hit.path);
		if (!file) {
			skipped.push({ path: hit.path, reason: 'no longer in the vault' });
			continue;
		}
		if (file.stat.mtime !== hit.mtime) {
			skipped.push({ path: hit.path, reason: 'edited since the scan' });
			continue;
		}

		const before = await app.vault.cachedRead(file);
		const offset = frontmatterOffset(app, file, req.skipFrontmatter);
		const body = offset ? before.slice(offset) : before;
		let steps: RuleStep[];
		try {
			steps = runRules(body, req.rules);
		} catch (e) {
			failed.push({ path: hit.path, error: e instanceof Error ? e.message : String(e) });
			continue;
		}
		const replaced = steps.length > 0 ? steps[steps.length - 1].after : body;
		const after = offset ? before.slice(0, offset) + replaced : replaced;
		if (after === before) {
			skipped.push({ path: hit.path, reason: 'replacement changes nothing' });
			continue;
		}

		const built = buildEdits(steps, offset);
		const entry: ReceiptEntry = {
			path: hit.path,
			afterHash: hashText(after),
			matchCount: steps.reduce((sum, step) => sum + step.matches.length, 0)
		};
		if (built) {
			entry.edits = built;
		} else {
			entry.before = before;
		}
		entries.push(entry);
		writes.push({ file, before, after });
	}

	await req.saveReceipt({
		startedAt: Date.now(),
		rules: req.rules,
		files: entries
	});
	const snapshotMs = performance.now() - snapshotStart;

	const writeStart = performance.now();
	// Looked up per write rather than scanned for: the linear search this
	// replaces ran inside a loop that already takes 15s at vault scale.
	const countByPath = new Map(entries.map(entry => [entry.path, entry.matchCount]));
	let changed = 0;
	let matches = 0;
	let done = 0;
	for (const write of writes) {
		done++;
		if (req.onProgress && done % 25 === 0) {
			await req.onProgress(done, writes.length);
		}
		try {
			let raced = false;
			// process() hands us the file as it is at write time. Comparing here
			// closes the last gap: anything that landed since the read above is
			// left alone rather than overwritten.
			await app.vault.process(write.file, (data) => {
				if (data !== write.before) {
					raced = true;
					return data;
				}
				return write.after;
			});
			if (raced) {
				skipped.push({ path: write.file.path, reason: 'edited during the run' });
				continue;
			}
			changed++;
			matches += countByPath.get(write.file.path) ?? 0;
		} catch (e) {
			failed.push({ path: write.file.path, error: String(e) });
		}
	}

	return { changed, matches, skipped, failed, snapshotMs, writeMs: performance.now() - writeStart };
}

export interface UndoOutcome {
	restored: number;
	skipped: { path: string; reason: string }[];
	failed: { path: string; error: string }[];
	undoMs: number;
}

// Puts each file back to its `before`, but only where the current content still
// hashes to what the run wrote. A file touched since then is left alone.
export async function undoVaultReplace(
	app: App,
	receipt: ApplyReceipt,
	onProgress?: (done: number, total: number) => Promise<void>
): Promise<UndoOutcome> {
	const skipped: { path: string; reason: string }[] = [];
	const failed: { path: string; error: string }[] = [];
	const started = performance.now();
	let restored = 0;
	let done = 0;

	for (const entry of receipt.files) {
		done++;
		if (onProgress && done % 25 === 0) {
			await onProgress(done, receipt.files.length);
		}
		const file = app.vault.getFileByPath(entry.path);
		if (!file) {
			skipped.push({ path: entry.path, reason: 'no longer in the vault' });
			continue;
		}
		try {
			let mismatched = false;
			await app.vault.process(file, (data) => {
				if (hashText(data) !== entry.afterHash) {
					mismatched = true;
					return data;
				}
				return entry.edits ? reverseSteps(data, entryEdits(entry.edits)) : (entry.before ?? data);
			});
			if (mismatched) {
				skipped.push({ path: entry.path, reason: 'changed since the replace' });
				continue;
			}
			restored++;
		} catch (e) {
			failed.push({ path: entry.path, error: String(e) });
		}
	}

	return { restored, skipped, failed, undoMs: performance.now() - started };
}
