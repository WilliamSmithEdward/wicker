import type * as vscode from 'vscode';
import type { OffsetRange, SymfonyRoute } from '@wicker/core';

export type StimulusDocSection =
  | 'controllers'
  | 'actions'
  | 'targets'
  | 'values'
  | 'css-classes'
  | 'outlets'
  | 'lifecycle-callbacks';

export type FrontendTarget = { projectPath: string; range: OffsetRange; label: string };
export type FrontendCandidate = FrontendTarget & {
  name: string;
  kind: vscode.CompletionItemKind;
  documentation?: string;
  /** True when `documentation` is pre-formatted, safely escaped Markdown. */
  markdown?: boolean;
  docSection?: StimulusDocSection;
  insertText?: string | vscode.SnippetString;
};
export type OutletConnection = { controller: string; outlet: string };
export type FrontendQuery = {
  range: OffsetRange;
  name: string;
  candidates: FrontendCandidate[];
  routes?: readonly SymfonyRoute[];
  targets?: FrontendTarget[];
  /** Explicit reference locations (template bindings and in-controller uses) for Find All References. */
  references?: FrontendTarget[];
  documentation?: string;
  /** True when `documentation` is pre-formatted, safely escaped Markdown. */
  markdown?: boolean;
  docSection?: StimulusDocSection;
  outlet?: OutletConnection;
  declarations?: FrontendTarget[];
};
