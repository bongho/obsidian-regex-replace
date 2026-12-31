/**
 * Regex Replace Plugin - Unit Tests
 * Run with: npm test
 * (ts-node --transpile-only against tsconfig.test.json, which compiles to
 *  CommonJS so this file can import src/ directly. The repo's own tsconfig
 *  targets ESNext for the esbuild bundle and would not resolve these imports.)
 */

import { RegexEngine, parsePipelineRuleset, computePreviewWindow } from './src/engine';
import {
	ApplyReceipt,
	PipelineRule,
	ReceiptEdit,
	hashText,
	isSelectionOnly,
	replayEdits,
	resolveTargetText,
	reverseEdits,
	reverseSteps,
	withGlobalFlag
} from './src/types';
import { isExcluded } from './src/vault-scan';
import { applyVaultReplace, buildEdits, undoVaultReplace } from './src/vault-apply';
import { findInvalidRule, runRules, scanRuleset, vaultRuleSets } from './src/vault-ruleset';
import { MATCH_WORKER_SOURCE } from './src/match-worker';
import type { FileMatches, Matcher } from './src/vault-match';
import type { App } from 'obsidian';
import { readFileSync } from 'fs';
import { runInNewContext } from 'vm';

// ============================================================================
// Test Framework
// ============================================================================

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
	try {
		fn();
		console.log(`✅ ${name}`);
		passed++;
	} catch (e) {
		console.log(`❌ ${name}`);
		console.log(`   Error: ${e}`);
		failed++;
	}
}

const pendingTests: { name: string; fn: () => Promise<void> }[] = [];

function testAsync(name: string, fn: () => Promise<void>) {
	pendingTests.push({ name, fn });
}

function assertEqual(actual: any, expected: any, message?: string) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(`${message || 'Assertion failed'}\n   Expected: ${JSON.stringify(expected)}\n   Actual: ${JSON.stringify(actual)}`);
	}
}

function assertTrue(condition: boolean, message?: string) {
	if (!condition) {
		throw new Error(message || 'Expected true but got false');
	}
}

// ============================================================================
// Test Cases
// ============================================================================

console.log('\n========================================');
console.log('Regex Replace Plugin - Unit Tests');
console.log('========================================\n');

// --- Basic Replace Tests ---
console.log('--- Basic Replace ---');

test('Simple text replacement', () => {
	const result = RegexEngine.execute('hello world', 'world', 'universe', 'g');
	assertEqual(result, 'hello universe');
});

test('Global replacement (multiple matches)', () => {
	const result = RegexEngine.execute('cat cat cat', 'cat', 'dog', 'g');
	assertEqual(result, 'dog dog dog');
});

test('Non-global replacement (first match only)', () => {
	const result = RegexEngine.execute('cat cat cat', 'cat', 'dog', '');
	assertEqual(result, 'dog cat cat');
});

test('Backslash escapes in the replacement become real characters', () => {
	assertEqual(RegexEngine.execute('a,b', ',', '\\n', 'g'), 'a\nb');
});

test('Case insensitive replacement', () => {
	const result = RegexEngine.execute('Hello HELLO hello', 'hello', 'hi', 'gi');
	assertEqual(result, 'hi hi hi');
});

test('Unicode property escapes need u', () => {
	// The issue #24 reply recommends \p{Ll} for non-Latin lowercase, which is
	// a literal "p{Ll}" without the u flag. The dialog has to be able to set it.
	assertEqual(RegexEngine.execute('- Ápple', '(- )(\\p{Ll})', '$1X', 'gu'), '- Ápple');
	assertEqual(RegexEngine.execute('- ápple', '(- )(\\p{Ll})', '$1X', 'gu'), '- Xpple');
});

test('Dot spans newlines only with s', () => {
	// The modal gained an s checkbox; without it a block pattern stops at the
	// first line break and silently replaces nothing.
	assertEqual(RegexEngine.execute('<a>\nx\n</a>', '<a>.*</a>', 'Y', 'gs'), 'Y');
	assertEqual(RegexEngine.execute('<a>\nx\n</a>', '<a>.*</a>', 'Y', 'g'), '<a>\nx\n</a>');
});

// --- Regex Pattern Tests ---
console.log('\n--- Regex Patterns ---');

test('Digit pattern \\d+', () => {
	const result = RegexEngine.execute('abc123def456', '\\d+', 'NUM', 'g');
	assertEqual(result, 'abcNUMdefNUM');
});

test('Word boundary \\b', () => {
	const result = RegexEngine.execute('cat catalog cats', '\\bcat\\b', 'dog', 'g');
	assertEqual(result, 'dog catalog cats');
});

test('Multiline ^ anchor', () => {
	const result = RegexEngine.execute('line1\nline2\nline3', '^', '> ', 'gm');
	assertEqual(result, '> line1\n> line2\n> line3');
});

test('Whitespace pattern \\s+', () => {
	const result = RegexEngine.execute('too   many    spaces', '\\s+', ' ', 'g');
	assertEqual(result, 'too many spaces');
});

// --- Capture Group Tests ---
console.log('\n--- Capture Groups ---');

test('Simple capture group $1', () => {
	const result = RegexEngine.execute('hello world', '(\\w+) (\\w+)', '$2 $1', 'g');
	assertEqual(result, 'world hello');
});

test('Date format conversion', () => {
	const result = RegexEngine.execute('2024-12-08', '(\\d{4})-(\\d{2})-(\\d{2})', '$3/$2/$1', 'g');
	assertEqual(result, '08/12/2024');
});

test('Markdown link to plain text', () => {
	const result = RegexEngine.execute('[Click here](https://example.com)', '\\[(.+?)\\]\\((.+?)\\)', '$1: $2', 'g');
	assertEqual(result, 'Click here: https://example.com');
});

test('Multiple capture groups', () => {
	const result = RegexEngine.execute('John Doe, Jane Smith', '(\\w+) (\\w+)', '$2, $1', 'g');
	assertEqual(result, 'Doe, John, Smith, Jane');
});

// --- Case Operator Tests ---
console.log('\n--- Case Operators ---');

test('\\U uppercases a group (issue #24)', () => {
	const result = RegexEngine.execute('- element 1\n- element 2', '(- )([a-z])', '$1\\U$2', 'gm');
	assertEqual(result, '- Element 1\n- Element 2');
});

test('\\U runs until \\E', () => {
	const result = RegexEngine.execute('ab cd', '(\\w+) (\\w+)', '\\U$1\\E-$2', 'g');
	assertEqual(result, 'AB-cd');
});

test('\\U with no \\E reaches the end of the template', () => {
	assertEqual(RegexEngine.execute('abc', '(a)(b)', '\\U$1x$2', 'g'), 'AXBc');
});

test('\\L lowercases what follows', () => {
	assertEqual(RegexEngine.execute('HELLO', '(\\w+)', '\\L$1', 'g'), 'hello');
});

test('\\u touches only the next character', () => {
	assertEqual(RegexEngine.execute('john doe', '(\\w+) (\\w+)', '\\u$1 \\u$2', 'g'), 'John Doe');
});

test('\\l touches only the next character', () => {
	assertEqual(RegexEngine.execute('HELLO', '(\\w+)', '\\l$1', 'g'), 'hELLO');
});

test('\\u carries past an empty group', () => {
	assertEqual(RegexEngine.execute('ab', '(x?)(ab)', '\\u$1$2', 'g'), 'Ab');
});

test('Case operators reset between matches', () => {
	assertEqual(RegexEngine.execute('a b', '(\\w)', '\\u$1', 'g'), 'A B');
});

test('Preview shows the cased replacement too', () => {
	const result = RegexEngine.preview('- a', '(- )([a-z])', '$1\\U$2', 'gm');
	if ('error' in result) throw new Error(result.error);
	assertEqual(result.matches[0].replacement, '- A');
	assertEqual(result.replaced, '- A');
});

test('$$ and $& survive the hand-rolled expansion', () => {
	assertEqual(RegexEngine.execute('ab', 'b', '$$$&', 'g'), 'a$b');
});

test('Named groups still expand', () => {
	assertEqual(RegexEngine.execute('ab', '(?<first>a)(?<second>b)', '$<second>$<first>', 'g'), 'ba');
});

test('A two-digit reference falls back when that group is absent', () => {
	assertEqual(RegexEngine.execute('ab', '(a)', '$12', 'g'), 'a2b');
});

test('An unknown escape stays as written', () => {
	assertEqual(RegexEngine.execute('a', 'a', '\\d', 'g'), '\\d');
});

test('\\n still becomes a newline', () => {
	assertEqual(RegexEngine.execute('a,b', ',', '\\n', 'g'), 'a\nb');
});

// --- Preview Function Tests ---
console.log('\n--- Preview Function ---');

test('Preview returns correct match count', () => {
	const result = RegexEngine.preview('cat dog cat bird cat', 'cat', 'kitten', 'g');
	assertTrue(!('error' in result));
	if (!('error' in result)) {
		assertEqual(result.matchCount, 3);
	}
});

test('Preview returns match info with positions', () => {
	const result = RegexEngine.preview('abc123def', '\\d+', 'NUM', 'g');
	assertTrue(!('error' in result));
	if (!('error' in result)) {
		assertEqual(result.matches[0].index, 3);
		assertEqual(result.matches[0].match, '123');
		assertEqual(result.matches[0].replacement, 'NUM');
	}
});

test('Preview shows before/after correctly', () => {
	const result = RegexEngine.preview('hello world', 'world', 'universe', 'g');
	assertTrue(!('error' in result));
	if (!('error' in result)) {
		assertEqual(result.original, 'hello world');
		assertEqual(result.replaced, 'hello universe');
	}
});

// Regression for the reason collectMatches substitutes groups from the exec
// result instead of re-running the regex on the matched substring: the
// substring has no surrounding context, so the assertion fails there and the
// preview shows the match unchanged while the applied replacement differs.
test('Preview replacement survives a lookahead assertion', () => {
	const result = RegexEngine.preview('a1 b2', '\\d(?= b)', 'X', 'g');
	assertTrue(!('error' in result));
	if (!('error' in result)) {
		assertEqual(result.matchCount, 1);
		assertEqual(result.matches[0].replacement, 'X');
		assertEqual(result.replaced, 'aX b2');
	}
});

// --- Edge Cases ---
console.log('\n--- Edge Cases ---');

test('Empty string input', () => {
	const result = RegexEngine.execute('', 'test', 'replace', 'g');
	assertEqual(result, '');
});

test('Empty pattern', () => {
	const result = RegexEngine.execute('hello', '', 'X', 'g');
	assertEqual(result, 'XhXeXlXlXoX');
});

test('No matches found', () => {
	const result = RegexEngine.execute('hello world', 'xyz', 'replace', 'g');
	assertEqual(result, 'hello world');
});

test('Special regex characters in replacement', () => {
	const result = RegexEngine.execute('test', 'test', '$$$', 'g');
	assertEqual(result, '$$');  // $$ becomes single $
});

test('Unicode characters', () => {
	const result = RegexEngine.execute('한글 테스트 한글', '한글', '영어', 'g');
	assertEqual(result, '영어 테스트 영어');
});

test('Very long string (performance)', () => {
	const longString = 'a'.repeat(10000) + 'test' + 'b'.repeat(10000);
	const result = RegexEngine.execute(longString, 'test', 'replaced', 'g');
	assertTrue(typeof result === 'string' && result.includes('replaced'));
});

test('Newlines and special whitespace', () => {
	const result = RegexEngine.execute('line1\n\tline2\r\nline3', '\\s+', ' ', 'g');
	assertEqual(result, 'line1 line2 line3');
});

// --- Error Handling ---
console.log('\n--- Error Handling ---');

test('Invalid regex pattern returns error', () => {
	const result = RegexEngine.execute('test', '[invalid', 'replace', 'g');
	assertTrue(typeof result === 'object' && 'error' in result);
});

test('Invalid regex in preview returns error', () => {
	const result = RegexEngine.preview('test', '(unclosed', 'replace', 'g');
	assertTrue('error' in result);
});

test('Compile returns null for invalid pattern', () => {
	const result = RegexEngine.compile('[invalid', 'g');
	assertEqual(result, null);
});

// --- Obsidian-specific Use Cases ---
console.log('\n--- Obsidian Use Cases ---');

test('Convert wiki links to markdown links', () => {
	const result = RegexEngine.execute('Check [[My Note]] for details', '\\[\\[(.+?)\\]\\]', '[$1]($1.md)', 'g');
	assertEqual(result, 'Check [My Note](My Note.md) for details');
});

test('Remove YAML frontmatter markers', () => {
	const text = '---\ntitle: Test\n---\nContent here';
	const result = RegexEngine.execute(text, '^---\\n[\\s\\S]*?\\n---\\n', '', '');
	assertEqual(result, 'Content here');
});

test('Convert headers H2 to H3', () => {
	const result = RegexEngine.execute('## Header\n## Another', '^## ', '### ', 'gm');
	assertEqual(result, '### Header\n### Another');
});

test('Remove bold markers', () => {
	const result = RegexEngine.execute('This is **bold** text', '\\*\\*(.+?)\\*\\*', '$1', 'g');
	assertEqual(result, 'This is bold text');
});

test('Convert bullet points to numbered list', () => {
	let counter = 0;
	// Note: This tests the basic pattern; actual numbering would need state
	const result = RegexEngine.execute('- item1\n- item2\n- item3', '^- ', '1. ', 'gm');
	assertEqual(result, '1. item1\n1. item2\n1. item3');
});

console.log('\n--- Preview Window ---');

test('Small doc: no windowing', () => {
	assertEqual(computePreviewWindow(500, 10, 1000, 200), { start: 0, end: 500 });
});

test('Match at index 0 in large doc', () => {
	assertEqual(computePreviewWindow(5000, 0, 1000, 200), { start: 0, end: 1000 });
});

test('Far match: window centered before match', () => {
	assertEqual(computePreviewWindow(5000, 3000, 1000, 200), { start: 2800, end: 3800 });
});

test('Match near EOF: tail-clamp and left-shift', () => {
	assertEqual(computePreviewWindow(5000, 4950, 1000, 200), { start: 4000, end: 5000 });
});

test('First match within context: window starts at 0', () => {
	assertEqual(computePreviewWindow(5000, 100, 1000, 200), { start: 0, end: 1000 });
});

test('Boundary: textLength equals maxLen', () => {
	assertEqual(computePreviewWindow(1000, 900, 1000, 200), { start: 0, end: 1000 });
});

// --- Pipeline Execution ---
console.log('\n--- Pipeline Execution ---');

test('Pipeline applies rules in sequence', () => {
	const rules: PipelineRule[] = [
		{ search: 'cat', replace: 'dog', flags: 'g' },
		{ search: 'dog', replace: 'fox', flags: 'g' }
	];
	const { result } = RegexEngine.executePipeline('cat cat', rules);
	assertEqual(result, 'fox fox');  // cat->dog->fox, order matters
});

test('Pipeline cumulative transform', () => {
	const rules: PipelineRule[] = [
		{ search: '##\\s', replace: '### ', flags: 'gm' },
		{ search: '\\s+', replace: ' ', flags: 'g' }
	];
	const { result } = RegexEngine.executePipeline('##  Header', rules);
	assertEqual(result, '### Header');
});

test('Pipeline skips bad rule and reports warning', () => {
	const rules: PipelineRule[] = [
		{ search: '[invalid', replace: 'x', flags: 'g' },
		{ search: 'foo', replace: 'bar', flags: 'g' }
	];
	const { result, warnings } = RegexEngine.executePipeline('foo', rules);
	assertEqual(result, 'bar');
	assertEqual(warnings.length, 1);
});

// --- Pipeline Ruleset Parsing ---
console.log('\n--- Pipeline Ruleset Parsing ---');

test('Parse single rule', () => {
	const rules = parsePipelineRuleset('"foo"->"bar"');
	assertEqual(rules, [{ search: 'foo', replace: 'bar', flags: 'gm' }]);
});

test('Parse multiple rules in one file', () => {
	const rules = parsePipelineRuleset('"foo"->"bar"\n"\\s+"->" "');
	assertEqual(rules.length, 2);
	assertEqual(rules[1], { search: '\\s+', replace: ' ', flags: 'gm' });
});

test('Parse inline flags override default', () => {
	const rules = parsePipelineRuleset('"foo"gi->"bar"');
	assertEqual(rules[0].flags, 'gi');
});

test('Parse newline variations around arrow', () => {
	const rules = parsePipelineRuleset('"foo"\n->\n"bar"');
	assertEqual(rules, [{ search: 'foo', replace: 'bar', flags: 'gm' }]);
});

test('Parse multi-line replacement', () => {
	const rules = parsePipelineRuleset('"foo"->"line1\nline2"');
	assertEqual(rules[0].replace, 'line1\nline2');
});

test('Parse skips blank lines between rules', () => {
	const rules = parsePipelineRuleset('"a"->"b"\n\n\n"c"->"d"');
	assertEqual(rules.length, 2);
});

// --- Selection-only Resolution ---
console.log('\n--- Selection-only Resolution ---');

test('Stored selectionOnly wins over the global default', () => {
	assertEqual(isSelectionOnly({ selectionOnly: true }, { defaultSelectionOnly: false }), true);
	assertEqual(isSelectionOnly({ selectionOnly: false }, { defaultSelectionOnly: true }), false);
});

test('Ruleset without a stored value follows the global default', () => {
	assertEqual(isSelectionOnly({}, { defaultSelectionOnly: true }), true);
	assertEqual(isSelectionOnly({}, { defaultSelectionOnly: false }), false);
});

// --- Selection-only Target Text ---
console.log('\n--- Selection-only Target Text ---');

test('Selection-only with a selection targets the selection', () => {
	assertEqual(resolveTargetText(true, 'picked', 'whole note'), 'picked');
});

test('Selection-only with no selection refuses instead of widening', () => {
	// The bug this guards: an empty selection used to fall back to the whole
	// note, so "replace in selection only" rewrote the entire file.
	assertEqual(resolveTargetText(true, '', 'whole note'), null);
});

test('Whole-note mode ignores the selection', () => {
	assertEqual(resolveTargetText(false, 'picked', 'whole note'), 'whole note');
	assertEqual(resolveTargetText(false, '', 'whole note'), 'whole note');
});

// --- Vault Scan Excludes ---
console.log('\n--- Vault Scan Excludes ---');

test('A bare folder name covers everything beneath it', () => {
	assertEqual(isExcluded('Archive/2020/note.md', ['Archive']), true);
	assertEqual(isExcluded('Archived/note.md', ['Archive']), false);
});

test('Single star stays inside one path segment', () => {
	assertEqual(isExcluded('Templates/daily.md', ['Templates/*']), true);
	assertEqual(isExcluded('Templates/work/daily.md', ['Templates/*']), false);
});

test('Double star crosses segments and allows none', () => {
	assertEqual(isExcluded('Templates/work/daily.md', ['Templates/**']), true);
	assertEqual(isExcluded('a/b/c.md', ['a/**/c.md']), true);
	assertEqual(isExcluded('a/c.md', ['a/**/c.md']), true);
});

test('Extension globs match anywhere the pattern says', () => {
	assertEqual(isExcluded('draw.excalidraw.md', ['*.excalidraw.md']), true);
	assertEqual(isExcluded('sub/draw.excalidraw.md', ['*.excalidraw.md']), false);
	assertEqual(isExcluded('sub/draw.excalidraw.md', ['**/*.excalidraw.md']), true);
});

test('Dots in a pattern are literal, not any-character', () => {
	assertEqual(isExcluded('axmd/note.md', ['a.md']), false);
});

test('Blank lines never exclude anything', () => {
	assertEqual(isExcluded('note.md', ['', '   ']), false);
});

// --- Receipt Fingerprint ---
console.log('\n--- Receipt Fingerprint ---');

test('Same text hashes the same, different text does not', () => {
	assertEqual(hashText('# Heading\n\nbody'), hashText('# Heading\n\nbody'));
	assertTrue(hashText('a') !== hashText('b'));
});

test('A one-character edit changes the hash', () => {
	// This is the whole job: undo must refuse a file that moved since the write.
	assertTrue(hashText('note text') !== hashText('note texts'));
	assertTrue(hashText('note text') !== hashText('note Text'));
});

test('Empty text hashes to the FNV offset basis', () => {
	assertEqual(hashText(''), 0x811c9dc5);
});

test('Hash stays inside unsigned 32-bit range', () => {
	for (const s of ['', 'a', '한글 노트', 'x'.repeat(5000)]) {
		const h = hashText(s);
		assertTrue(h >= 0 && h <= 0xffffffff && Number.isInteger(h));
	}
});

// --- Receipt Edits (round trip) ---
console.log('\n--- Receipt Edits ---');

const roundTrip = (before: string, edits: ReceiptEdit[]) => {
	const after = replayEdits(before, edits);
	return { after, back: reverseEdits(after, edits) };
};

test('Replacement that grows the text reverses exactly', () => {
	const before = 'see [[a]] and [[b]] here';
	const edits = [
		{ index: 4, before: '[[', after: '[[ ' },
		{ index: 14, before: '[[', after: '[[ ' }
	];
	const r = roundTrip(before, edits);
	assertEqual(r.after, 'see [[ a]] and [[ b]] here');
	assertEqual(r.back, before);
});

test('Replacement that shrinks the text reverses exactly', () => {
	const before = 'ALPHA and ALPHA again';
	const edits = [
		{ index: 0, before: 'ALPHA', after: 'X' },
		{ index: 10, before: 'ALPHA', after: 'X' }
	];
	const r = roundTrip(before, edits);
	assertEqual(r.after, 'X and X again');
	assertEqual(r.back, before);
});

test('Deletion reverses exactly', () => {
	const before = 'keep  drop  keep';
	const edits = [{ index: 6, before: 'drop', after: '' }];
	const r = roundTrip(before, edits);
	assertEqual(r.after, 'keep    keep');
	assertEqual(r.back, before);
});

test('An edit at position zero and one at the end both survive', () => {
	const before = 'xmiddlex';
	const edits = [
		{ index: 0, before: 'x', after: 'YY' },
		{ index: 7, before: 'x', after: 'ZZZ' }
	];
	const r = roundTrip(before, edits);
	assertEqual(r.after, 'YYmiddleZZZ');
	assertEqual(r.back, before);
});

test('Korean text round-trips (code units, not bytes)', () => {
	const before = '노트 ALPHA 노트';
	const edits = [{ index: 3, before: 'ALPHA', after: '베타' }];
	const r = roundTrip(before, edits);
	assertEqual(r.after, '노트 베타 노트');
	assertEqual(r.back, before);
});

test('No edits leaves the text alone in both directions', () => {
	const r = roundTrip('unchanged', []);
	assertEqual(r.after, 'unchanged');
	assertEqual(r.back, 'unchanged');
});

// --- Vault Flag Normalisation ---
console.log('\n--- Vault Flag Normalisation ---');

test('Flags without g gain it', () => {
	// The bug this guards: counting forces g, String.replace does not, so an
	// "i"-only run reported every match and changed only the first.
	assertEqual(withGlobalFlag('i'), 'ig');
	assertEqual(withGlobalFlag(''), 'g');
	assertEqual(withGlobalFlag('im'), 'img');
});

test('Flags already carrying g are untouched', () => {
	assertEqual(withGlobalFlag('g'), 'g');
	assertEqual(withGlobalFlag('gm'), 'gm');
	assertEqual(withGlobalFlag('gi'), 'gi');
});

// --- Vault Rulesets ---
console.log('\n--- Vault Rulesets ---');

const rule = (search: string, replace: string, flags = 'g'): PipelineRule => ({ search, replace, flags });

const starterRules = () => {
	const block = readFileSync('README.md', 'utf8').match(/### Starter pipeline[\s\S]*?```text\n([\s\S]*?)```/);
	return parsePipelineRuleset(block?.[1] ?? '');
};

// Runs the shipped worker source in this thread, so the scan is tested against
// the real message protocol rather than a stand-in for it.
function workerMatcher(userAgent = 'Chrome/1', now = () => 0): Matcher {
	type Reply = { type: string; message?: string; results: FileMatches[] };
	let reply: Reply = { type: 'none', results: [] };
	const self = {
		postMessage: (msg: Reply) => { reply = msg; },
		onmessage: (_event: { data: unknown }): void => {},
		navigator: { userAgent },
		performance: { now }
	};
	runInNewContext(MATCH_WORKER_SOURCE, { self });
	return {
		run: async (files, r) => {
			self.onmessage({ data: { type: 'batch', files, rule: r } });
			if (reply.type === 'error') throw new Error(reply.message);
			return reply.results;
		},
		dispose: () => {}
	};
}

function fakeVault(contents: Record<string, string>, frontmatterEnd = 0) {
	const writes: string[] = [];
	const app = {
		vault: {
			getFileByPath: (path: string) => path in contents ? { path, stat: { mtime: 1 } } : null,
			cachedRead: async (file: { path: string }) => contents[file.path],
			process: async (file: { path: string }, fn: (data: string) => string) => {
				contents[file.path] = fn(contents[file.path]);
				writes.push(file.path);
			}
		},
		metadataCache: {
			getFileCache: () => ({ frontmatterPosition: { end: { offset: frontmatterEnd } } })
		}
	} as unknown as App;
	return { app, contents, writes };
}

const hitFor = (path: string) => ({ path, matchCount: 1, matches: [], selected: true, mtime: 1 });

test('README starter pipeline cleans text without eating letters', () => {
	const steps = runRules('the cat  sat\t \n\n\n\n- a\n    - nested  item\nlast', starterRules());
	assertEqual(steps.length, 3);
	assertEqual(steps[2].after, 'the cat sat\n\n- a\n    - nested item\nlast');
});

test('A ruleset run gives a file what the single-note pipeline gives it', () => {
	const rules = [rule('a', 'b', 'i'), rule('b+', '<$&>', 'g'), rule('^', '> ', 'gm')];
	const text = 'Aab\nabba';
	const steps = runRules(text, rules);
	assertEqual(steps[2].after, RegexEngine.executePipeline(text, rules).result);
	assertEqual(steps[0].matches.length, 1);
});

test('A bad rule stops a vault ruleset and is named', () => {
	assertEqual(findInvalidRule([rule('a', 'b'), rule('(', '')]), 'Rule 2 ("("): Invalid regular expression');
	assertEqual(findInvalidRule([rule('a', 'b')]), null);
	let message = '';
	try { runRules('a', [rule('a', 'b'), rule('(', '')]); } catch (e) { message = (e as Error).message; }
	assertEqual(message, 'Rule 2 ("("): Invalid regular expression');
});

test('Selection-only rulesets are kept out of vault runs', () => {
	const set = (name: string, selectionOnly?: boolean) => ({ name, source: '', rules: [], selectionOnly });
	const ruleSets = [set('on', true), set('off', false), set('unset')];
	assertEqual(vaultRuleSets({ ruleSets, defaultSelectionOnly: false }).map(r => r.name), ['off', 'unset']);
	assertEqual(vaultRuleSets({ ruleSets, defaultSelectionOnly: true }).map(r => r.name), ['off']);
});

test('Edits of several rules unwind to the original', () => {
	const before = 'one two one';
	const steps = runRules(before, [rule('one', 'three'), rule('three', '3'), rule('3 two', '')]);
	const lists = buildEdits(steps, 0);
	assertEqual(lists?.length, 3);
	assertEqual(reverseSteps(steps[2].after, lists ?? []), before);
});

testAsync('Scan feeds each rule the previous output and drops net-zero files', async () => {
	const hits = await scanRuleset(workerMatcher(), [
		{ path: 'chain.md', text: 'a', offset: 0 },
		{ path: 'same.md', text: 'x', offset: 0 },
		{ path: 'none.md', text: 'q', offset: 0 }
	], [rule('a', 'b'), rule('b', 'c'), rule('x', 'y'), rule('y', 'x')]);
	assertEqual(hits.map(h => h.path), ['chain.md']);
	assertEqual(hits[0].steps.map(s => [s.rule, s.matches[0].match, s.matches[0].replacement]), [[0, 'a', 'b'], [1, 'b', 'c']]);
});

testAsync('A stopped worker fails the scan and names the rule', async () => {
	const inner = workerMatcher();
	const matcher: Matcher = {
		run: async (files, r) => {
			if (r?.search === 'slow') throw new Error('Matching stopped');
			return inner.run(files, r);
		},
		dispose: () => {}
	};
	let message = '';
	try {
		await scanRuleset(matcher, [{ path: 'n.md', text: 'a', offset: 0 }], [rule('a', 'b'), rule('slow', '')]);
	} catch (e) { message = (e as Error).message; }
	assertEqual(message, 'Rule 2 ("slow"): Matching stopped');
});

const IOS_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const CHROME_AGENT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

testAsync('A slow empty search on WebKit stops the scan instead of counting as no match', async () => {
	const clock = () => { let t = 0; return () => (t += 500); };
	const files = [{ path: 'n.md', text: 'q', offset: 0 }];
	let message = '';
	try { await scanRuleset(workerMatcher(IOS_AGENT, clock()), files, [rule('a', 'b')]); }
	catch (e) { message = (e as Error).message; }
	assertEqual(message, 'Rule 1 ("a"): Matching stopped at "n.md". The pattern is too slow to run across the vault.');
	assertEqual(await scanRuleset(workerMatcher(CHROME_AGENT, clock()), files, [rule('a', 'b')]), []);
});

testAsync('One device stall on WebKit is retried and loses no match', async () => {
	const times = [0, 1, 1, 900];
	let last = 900;
	const now = () => times.shift() ?? ++last;
	const hits = await scanRuleset(workerMatcher(IOS_AGENT, now), [{ path: 'n.md', text: 'a-', offset: 0 }], [rule('a', 'b')]);
	assertEqual(hits.map(h => h.steps[0].matches.length), [1]);
});

testAsync('Apply writes once and one undo restores the whole ruleset', async () => {
	const head = '---\nt: cat\n---\n';
	const original = `${head}cat cat dog`;
	const { app, contents, writes } = fakeVault({ 'n.md': original }, head.length);
	let receipt: ApplyReceipt = { startedAt: 0, rules: [], files: [] };
	const outcome = await applyVaultReplace(app, {
		hits: [hitFor('n.md')],
		rules: [rule('cat', 'bird'), rule('bird dog', 'fish'), rule('i', 'I', 'm')],
		skipFrontmatter: true,
		saveReceipt: async (r) => { receipt = JSON.parse(JSON.stringify(r)) as ApplyReceipt; }
	});
	assertEqual(outcome.changed, 1);
	assertEqual(contents['n.md'], `${head}bIrd fish`);
	assertEqual(writes, ['n.md']);
	assertEqual(receipt.files[0].before, undefined, 'should store edits, not the file');
	assertEqual((await undoVaultReplace(app, receipt)).restored, 1);
	assertEqual(contents['n.md'], original);
});

testAsync('A receipt written by 1.5.0 can still be undone', async () => {
	const { app, contents } = fakeVault({ 'n.md': 'bXc' });
	const receipt = {
		startedAt: 0, rules: [], pattern: 'a', flags: 'g', replacement: 'X',
		files: [{ path: 'n.md', afterHash: hashText('bXc'), matchCount: 1, edits: [{ index: 1, before: 'aa', after: 'X' }] }]
	};
	assertEqual((await undoVaultReplace(app, receipt)).restored, 1);
	assertEqual(contents['n.md'], 'baac');
});

// ============================================================================
// Summary
// ============================================================================

async function finish() {
	for (const { name, fn } of pendingTests) {
		try {
			await fn();
			console.log(`✅ ${name}`);
			passed++;
		} catch (e) {
			console.log(`❌ ${name}`);
			console.log(`   Error: ${e}`);
			failed++;
		}
	}

	console.log('\n========================================');
	console.log(`Results: ${passed} passed, ${failed} failed`);
	console.log('========================================\n');

	if (failed > 0) {
		process.exit(1);
	}
}

void finish();
