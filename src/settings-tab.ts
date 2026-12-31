import { App, Notice, PluginSettingTab, Setting, SettingDefinitionItem } from 'obsidian';
import { parsePipelineRuleset } from './engine';
import { isSelectionOnly } from './types';
import type RegexReplacePlugin from '../main';

const RULESET_DESC = 'Each ruleset is a list of rules applied in sequence. Use regex-pipeline syntax: "SEARCH"->"REPLACE" (optional inline flags, e.g. "SEARCH"gi->"REPLACE"), one rule per block.';
const RULESET_PLACEHOLDER = '"foo"->"bar"\n"\\s+"->" "';
const FEEDBACK_URL = 'https://github.com/bongho/obsidian-regex-replace/issues/new/choose';
const SUPPORT_URL = 'https://buymeacoffee.com/bongho';

// Keys for the ruleset controls in the declarative path. Ruleset fields live
// inside an array, so they need composite keys resolved by
// get/setControlValue rather than a plain settings property name.
const RULESET_KEY = /^ruleSets\.(\d+)\.(name|source|selectionOnly)$/;

export class RegexReplaceSettingTab extends PluginSettingTab {
    plugin: RegexReplacePlugin;

    constructor(app: App, plugin: RegexReplacePlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    // Declarative settings (Obsidian 1.13.0+, see manifest.minAppVersion).
    // Returning a non-empty array makes Obsidian render the tab from these
    // definitions and index them for settings search; display() is not used.
    getSettingDefinitions(): SettingDefinitionItem[] {
        const ruleSets = this.plugin.settings.ruleSets;

        return [
            {
                name: 'Default flags',
                desc: 'Default regex flags (g=global, i=ignore case, m=multiline, s=dot matches newline, u=unicode)',
                control: { type: 'text', key: 'defaultFlags', placeholder: 'Enter flags' }
            },
            {
                name: 'Show preview',
                desc: 'Show before/after preview in the replace dialog',
                control: { type: 'toggle', key: 'showPreview' }
            },
            {
                name: 'History limit',
                desc: 'Maximum number of recent patterns to remember',
                control: { type: 'slider', key: 'historyLimit', min: 0, max: 50, step: 5 }
            },
            {
                name: 'Clear history',
                desc: 'Remove all saved patterns from history',
                // A button, not a click-anywhere row: clearing history is
                // destructive and should need a deliberate hit.
                render: (setting: Setting) => {
                    setting.addButton(button => button
                        .setButtonText('Clear')
                        .onClick(() => {
                            this.plugin.settings.recentPatterns = [];
                            void this.plugin.saveSettings();
                            new Notice('History cleared');
                        }));
                }
            },
            {
                name: 'Pipeline rulesets',
                desc: RULESET_DESC
            },
            {
                name: 'Apply to selection only by default',
                desc: 'New rulesets start with "apply to selection only" on. Rulesets saved before this option existed follow it too, until their own toggle is set.',
                control: { type: 'toggle', key: 'defaultSelectionOnly' }
            },
            {
                type: 'list',
                emptyState: 'No rulesets yet.',
                items: ruleSets.map((rs, index) => ({
                    type: 'page' as const,
                    name: rs.name || `Ruleset ${index + 1}`,
                    desc: `${rs.rules.length} rule(s)`,
                    items: [
                        {
                            name: 'Name',
                            control: {
                                type: 'text' as const,
                                key: `ruleSets.${index}.name`,
                                placeholder: 'Ruleset name'
                            }
                        },
                        {
                            name: 'Apply to selection only',
                            desc: 'Run this ruleset on the selected text. With nothing selected it does nothing instead of rewriting the note.',
                            control: {
                                type: 'toggle' as const,
                                key: `ruleSets.${index}.selectionOnly`
                            }
                        },
                        {
                            name: 'Rules',
                            desc: RULESET_DESC,
                            control: {
                                type: 'textarea' as const,
                                key: `ruleSets.${index}.source`,
                                placeholder: RULESET_PLACEHOLDER,
                                rows: 5
                            }
                        }
                    ]
                })),
                onDelete: (index: number) => {
                    ruleSets.splice(index, 1);
                    void this.plugin.saveSettings();
                    this.update();
                },
                addItem: {
                    name: 'Add ruleset',
                    action: () => {
                        ruleSets.push({
                            name: `Ruleset ${ruleSets.length + 1}`,
                            source: '',
                            rules: [],
                            selectionOnly: this.plugin.settings.defaultSelectionOnly
                        });
                        void this.plugin.saveSettings();
                        this.update();
                    }
                }
            },
            {
                name: 'Vault scan: excluded paths',
                desc: "One glob per line, matched against the vault-relative path (Archive, Templates/**, *.excalidraw.md). Obsidian's own excluded-files setting is not readable from the plugin API, so this list is separate from it. Hidden folders are already skipped.",
                control: { type: 'textarea', key: 'vaultExcludeGlobs', placeholder: 'Archive\nTemplates/**', rows: 3 }
            },
            {
                name: 'Vault scan: match timeout',
                desc: 'Milliseconds a batch of files may spend matching before the worker is killed. A pattern that backtracks cannot be interrupted any other way.',
                control: { type: 'slider', key: 'vaultMatchTimeoutMs', min: 500, max: 10000, step: 500 }
            },
            {
                name: 'Vault replace: warn above',
                desc: 'Show a stronger warning before replacing in more files than this. Writing measured about 2.7ms per file, so a few thousand files is several seconds that cannot be interrupted.',
                control: { type: 'slider', key: 'vaultApplyWarnFiles', min: 100, max: 5000, step: 100 }
            },
            {
                name: 'Import from regex-pipeline',
                desc: `Reads ruleset files from ${this.app.vault.configDir}/regex-rulesets/`,
                render: (setting: Setting) => {
                    setting.addButton(button => button
                        .setButtonText('Import')
                        .onClick(() => { void this.importFromRegexPipeline(); }));
                }
            },
            {
                name: 'Send feedback',
                desc: 'A pattern that misbehaved, or a feature you want next. Opens the issue tracker in your browser.',
                render: (setting: Setting) => {
                    setting.addButton(button => button
                        .setButtonText('Open GitHub')
                        .onClick(() => { window.open(FEEDBACK_URL, '_blank'); }));
                }
            },
            {
                name: 'Support this plugin',
                desc: 'Regex Replace is free. If it saved you time, you can buy me a coffee.',
                render: (setting: Setting) => {
                    setting.addButton(button => button
                        .setButtonText('☕ Buy me a coffee')
                        .onClick(() => { window.open(SUPPORT_URL, '_blank'); }));
                }
            }
        ];
    }

    getControlValue(key: string): unknown {
        const match = RULESET_KEY.exec(key);
        if (match) {
            const rs = this.plugin.settings.ruleSets[Number(match[1])];
            if (!rs) return match[2] === 'selectionOnly' ? false : '';
            if (match[2] === 'selectionOnly') {
                return isSelectionOnly(rs, this.plugin.settings);
            }
            return rs[match[2] as 'name' | 'source'];
        }

        switch (key) {
            case 'defaultFlags':
                return this.plugin.settings.defaultFlags;
            case 'defaultSelectionOnly':
                return this.plugin.settings.defaultSelectionOnly;
            case 'vaultExcludeGlobs':
                return this.plugin.settings.vaultExcludeGlobs;
            case 'vaultMatchTimeoutMs':
                return this.plugin.settings.vaultMatchTimeoutMs;
            case 'vaultApplyWarnFiles':
                return this.plugin.settings.vaultApplyWarnFiles;
            case 'showPreview':
                return this.plugin.settings.showPreview;
            case 'historyLimit':
                return this.plugin.settings.historyLimit;
            default:
                return undefined;
        }
    }

    async setControlValue(key: string, value: unknown): Promise<void> {
        const settings = this.plugin.settings;

        const match = RULESET_KEY.exec(key);
        if (match) {
            const rs = settings.ruleSets[Number(match[1])];
            if (!rs) return;
            if (match[2] === 'selectionOnly') {
                if (typeof value !== 'boolean') return;
                rs.selectionOnly = value;
            } else if (typeof value !== 'string') {
                return;
            } else if (match[2] === 'name') {
                // The page title picks the new name up on the next render;
                // calling update() here would rebuild the DOM mid-typing.
                rs.name = value;
            } else {
                rs.source = value;
                rs.rules = parsePipelineRuleset(value);
                await this.plugin.saveSettings();
                new Notice(`Ruleset "${rs.name}": ${rs.rules.length} rule(s) parsed`);
                return;
            }
        } else if (key === 'defaultSelectionOnly' && typeof value === 'boolean') {
            settings.defaultSelectionOnly = value;
        } else if (key === 'vaultExcludeGlobs' && typeof value === 'string') {
            settings.vaultExcludeGlobs = value;
        } else if (key === 'vaultMatchTimeoutMs' && typeof value === 'number') {
            settings.vaultMatchTimeoutMs = value;
        } else if (key === 'vaultApplyWarnFiles' && typeof value === 'number') {
            settings.vaultApplyWarnFiles = value;
        } else if (key === 'defaultFlags' && typeof value === 'string') {
            // Silently drop anything that is not a supported flag.
            settings.defaultFlags = value.replace(/[^gimsu]/g, '');
        } else if (key === 'showPreview' && typeof value === 'boolean') {
            settings.showPreview = value;
        } else if (key === 'historyLimit' && typeof value === 'number') {
            settings.historyLimit = value;
            settings.recentPatterns = settings.recentPatterns.slice(0, value);
        } else {
            return;
        }

        await this.plugin.saveSettings();
    }

    // Reads regex-pipeline ruleset files from `<configDir>/regex-rulesets/`,
    // converts each into a native RuleSet, and appends them. index.txt is skipped.
    private async importFromRegexPipeline(): Promise<void> {
        const adapter = this.app.vault.adapter;
        const dir = `${this.app.vault.configDir}/regex-rulesets`;

        if (!(await adapter.exists(dir))) {
            new Notice(`No regex-pipeline folder found at ${dir}`);
            return;
        }

        const listing = await adapter.list(dir);
        const ruleFiles = listing.files.filter(
            f => f.endsWith('.txt') && !f.endsWith('/index.txt')
        );

        let imported = 0;
        for (const file of ruleFiles) {
            try {
                const content = await adapter.read(file);
                const rules = parsePipelineRuleset(content);
                if (rules.length === 0) continue;
                const name = (file.split('/').pop() ?? file).replace(/\.txt$/, '');
                this.plugin.settings.ruleSets.push({
                    name,
                    source: content,
                    rules,
                    selectionOnly: this.plugin.settings.defaultSelectionOnly
                });
                imported++;
            } catch (e) {
                new Notice(`Failed to read ${file}: ${String(e)}`);
            }
        }

        await this.plugin.saveSettings();
        new Notice(`Imported ${imported} ruleset(s) from regex-pipeline`);
        this.update();
    }
}
