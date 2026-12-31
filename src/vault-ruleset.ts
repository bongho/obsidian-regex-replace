import { RegexEngine } from './engine';
import type { FileMatches, MatchPayload, Matcher } from './vault-match';
import {
	MatchInfo,
	PipelineRule,
	RegexReplaceSettings,
	RuleSet,
	VaultStepInfo,
	isSelectionOnly
} from './types';

// What one rule did to one text. `matches` holds only what was replaced, so a
// rule without `g` carries its first match and nothing else.
export interface RuleStep {
	before: string;
	after: string;
	matches: MatchInfo[];
}

export interface RulesetHit {
	path: string;
	steps: VaultStepInfo[];
}

function describeRule(rules: PipelineRule[], index: number): string {
	return `Rule ${index + 1} ("${rules[index].search}")`;
}

// Flags are honoured as the ruleset states them, unlike a typed pattern where
// `g` is forced: a rule must do to a file what it does to an open note.
function runRule(text: string, rules: PipelineRule[], index: number): RuleStep {
	const rule = rules[index];
	const flags = rule.flags || 'g';
	const preview = RegexEngine.preview(text, rule.search, rule.replace, flags);
	if ('error' in preview) {
		throw new Error(`${describeRule(rules, index)}: ${preview.error}`);
	}
	return {
		before: text,
		after: preview.replaced,
		matches: flags.includes('g') ? preview.matches : preview.matches.slice(0, 1)
	};
}

// Runs rules in sequence, each on the previous one's output. Throws on a bad
// rule instead of skipping it: half a ruleset across a vault is worse than none.
export function runRules(text: string, rules: PipelineRule[]): RuleStep[] {
	const steps: RuleStep[] = [];
	let current = text;
	for (let i = 0; i < rules.length; i++) {
		const step = runRule(current, rules, i);
		steps.push(step);
		current = step.after;
	}
	return steps;
}

// Names the first rule that does not compile, or null when all of them do.
export function findInvalidRule(rules: PipelineRule[]): string | null {
	const index = rules.findIndex(rule => !RegexEngine.compile(rule.search, rule.flags || 'g'));
	return index === -1 ? null : `${describeRule(rules, index)}: Invalid regular expression`;
}

// A selection-only ruleset promises never to touch the rest of a note, which a
// vault run cannot keep.
export function vaultRuleSets(
	settings: Pick<RegexReplaceSettings, 'ruleSets' | 'defaultSelectionOnly'>
): RuleSet[] {
	return settings.ruleSets.filter(ruleset => !isSelectionOnly(ruleset, settings));
}

// Every rule goes through the worker against the text it will really see before
// it runs here, so a pattern that only backtracks on an earlier rule's output
// still hits the watchdog. Returns the files whose final text differs.
export async function scanRuleset(
	matcher: Matcher,
	files: MatchPayload[],
	rules: PipelineRule[]
): Promise<RulesetHit[]> {
	const current = new Map(files.map(file => [file.path, file.text]));
	const steps = new Map<string, VaultStepInfo[]>();

	for (let i = 0; i < rules.length; i++) {
		const payloads = files.map(file => ({
			path: file.path, text: current.get(file.path) ?? '', offset: 0
		}));
		let results: FileMatches[];
		try {
			results = await matcher.run(payloads, rules[i]);
		} catch (e) {
			throw new Error(`${describeRule(rules, i)}: ${e instanceof Error ? e.message : String(e)}`);
		}
		for (const { path } of results) {
			const step = runRule(current.get(path) ?? '', rules, i);
			current.set(path, step.after);
			const list = steps.get(path) ?? [];
			list.push({ rule: i, search: rules[i].search, matches: step.matches });
			steps.set(path, list);
		}
	}

	return files
		.filter(file => current.get(file.path) !== file.text)
		.map(file => ({ path: file.path, steps: steps.get(file.path) ?? [] }));
}
