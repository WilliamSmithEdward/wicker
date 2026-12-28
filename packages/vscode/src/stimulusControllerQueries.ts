import * as vscode from 'vscode';
import {
  STIMULUS_VALUE_TYPES,
  controllerForReference,
  stimulusClassProperties,
  stimulusControllerContextAt,
  stimulusHtmlName,
  stimulusMemberUseRanges,
  stimulusOutletStem,
  stimulusTargetProperties,
  stimulusValueProperties,
  type StimulusController,
  type StimulusDispatch,
  type StimulusMember,
  type StimulusSource,
  type StimulusStaticKind,
  type StimulusValue,
} from '@wicker/core';
import { frontendIndex, stimulusMemberName, stimulusSourceOf } from './frontendProject.js';
import { codeBlock, escapeMarkdown, fileLinkList, inlineCode } from './hoverFormat.js';
import type { FrontendCandidate, FrontendQuery, FrontendTarget, StimulusDocSection } from './frontendQueries.js';
import type { ProjectSession, SessionManager } from './session.js';

interface ControllerBinding {
  readonly projectPath: string;
  readonly range: { readonly start: number; readonly end: number };
  readonly name: string;
  readonly event?: string;
  readonly defaultEvent?: string;
}

interface ControllerBindings {
  readonly mounts: ControllerBinding[];
  readonly targets: Map<string, ControllerBinding[]>;
  readonly values: Map<string, ControllerBinding[]>;
  readonly classes: Map<string, ControllerBinding[]>;
  readonly actions: Map<string, ControllerBinding[]>;
  readonly params: Map<string, ControllerBinding[]>;
  readonly eventListeners: Map<string, ControllerBinding[]>;
}

const STATIC_SPECS: Readonly<Record<StimulusStaticKind, {
  readonly label: string;
  readonly docSection: StimulusDocSection;
  readonly documentation: string;
  readonly snippet: string;
}>> = {
  targets: {
    label: 'Stimulus static targets',
    docSection: 'targets',
    documentation: 'Declares named target elements inside this controller\'s scope. Each name generates this.<name>Target, this.<name>Targets, this.has<Name>Target, and optional <name>TargetConnected / <name>TargetDisconnected callbacks.',
    snippet: "targets = ['${1:name}'];",
  },
  values: {
    label: 'Stimulus static values',
    docSection: 'values',
    documentation: 'Declares typed data attributes read and written as properties. Each entry maps a name to String, Number, Boolean, Array, Object, or { type, default }, and generates this.<name>Value, this.has<Name>Value, and <name>ValueChanged().',
    snippet: 'values = { ${1:name}: ${2|String,Number,Boolean,Array,Object|} };',
  },
  classes: {
    label: 'Stimulus static classes',
    docSection: 'css-classes',
    documentation: 'Declares logical CSS class names mapped from data-<controller>-<name>-class attributes. Each name generates this.<name>Class, this.<name>Classes, and this.has<Name>Class.',
    snippet: "classes = ['${1:name}'];",
  },
  outlets: {
    label: 'Stimulus static outlets',
    docSection: 'outlets',
    documentation: 'Declares identifiers of other Stimulus controllers this controller can connect to across the page via data-<controller>-<outlet>-outlet selectors.',
    snippet: "outlets = ['${1:controller}'];",
  },
  shouldLoad: {
    label: 'Stimulus static shouldLoad',
    docSection: 'controllers',
    documentation: 'Controls whether Stimulus loads and registers this controller class. Return false to skip loading in unsupported environments.',
    snippet: 'get shouldLoad() {\n\treturn ${1:true};\n}',
  },
  afterLoad: {
    label: 'Stimulus static afterLoad',
    docSection: 'controllers',
    documentation: 'Called once by Stimulus immediately after this controller class is registered with the application: afterLoad(identifier, application).',
    snippet: 'afterLoad(identifier, application) {\n\t$0\n}',
  },
};

const LIFECYCLE_DOCS: Readonly<Record<'initialize' | 'connect' | 'disconnect', {
  readonly label: string;
  readonly documentation: string;
  readonly snippet: string;
}>> = {
  initialize: {
    label: 'Stimulus lifecycle callback',
    documentation: 'Called once when Stimulus first instantiates this controller for an element, before connect().',
    snippet: 'initialize() {\n\t$0\n}',
  },
  connect: {
    label: 'Stimulus lifecycle callback',
    documentation: 'Called every time this controller connects to the DOM. Set up event listeners, timers, or initial DOM state here and tear them down in disconnect().',
    snippet: 'connect() {\n\t$0\n}',
  },
  disconnect: {
    label: 'Stimulus lifecycle callback',
    documentation: 'Called every time this controller disconnects from the DOM (for example during a Turbo visit or element removal). Clean up listeners and timers here.',
    snippet: 'disconnect() {\n\t$0\n}',
  },
};

const VALUE_TYPE_DOCS: Readonly<Record<string, string>> = {
  String: 'Reads the data attribute as a plain string (default: "").',
  Number: 'Parses the data attribute with Number(...) (default: 0).',
  Boolean: 'Interprets "false" / "0" (case-insensitive) as false, other values as true (default: false).',
  Array: 'Parses the data attribute as a JSON array (default: []).',
  Object: 'Parses the data attribute as a JSON object (default: {}).',
};

const VALUE_OPTION_DOCS: Readonly<Record<string, { readonly snippet: string; readonly documentation: string }>> = {
  type: {
    snippet: 'type: ${1|String,Number,Boolean,Array,Object|}',
    documentation: 'Constructor Stimulus uses to convert the data attribute: String, Number, Boolean, Array, or Object.',
  },
  default: {
    snippet: 'default: ${1}',
    documentation: 'Fallback value used when the element does not set this data attribute.',
  },
};

/**
 * IntelliSense, click-to-binding navigation, Find All References, and hovers
 * inside a Stimulus controller JS/TS file.
 */
export class StimulusControllerQueries {
  constructor(private readonly sessions: SessionManager) {}

  query(session: ProjectSession, path: string, source: string, offset: number): FrontendQuery | undefined {
    const controller = this.ownedController(session, path);
    if (!controller) { return undefined; }

    const info = stimulusSourceOf(session, path, source);
    const ctx = stimulusControllerContextAt(source, info, offset);
    if (!ctx) { return undefined; }

    switch (ctx.kind) {
      case 'static-keyword':
        return this.staticKeywordQuery(info, ctx.name, ctx.range);
      case 'target-declaration':
        return this.memberDeclarationQuery(session, controller, info, 'target', ctx.name, ctx.range);
      case 'class-declaration':
        return this.memberDeclarationQuery(session, controller, info, 'class', ctx.name, ctx.range);
      case 'value-declaration':
        return this.memberDeclarationQuery(session, controller, info, 'value', ctx.name, ctx.range);
      case 'value-type':
        return this.valueTypeQuery(ctx.valueName, ctx.name, ctx.range);
      case 'value-option':
        return this.valueOptionQuery(ctx.valueName, ctx.name, ctx.range);
      case 'lifecycle-callback':
        return this.lifecycleQuery(ctx.name, ctx.range);
      case 'action-method':
        return this.actionMethodQuery(session, controller, ctx.name, ctx.range);
      case 'dispatch':
        return this.dispatchQuery(session, controller, ctx.dispatch);
      case 'action-param':
        return this.actionParamQuery(session, controller, ctx.name, ctx.range);
      case 'class-body-member':
        return this.classBodyMemberQuery(session, controller, info, ctx.name, ctx.range);
      case 'controller-class':
        return this.controllerClassQuery(session, controller, ctx.range);
    }
  }

  /**
   * All references (template/script bindings + in-controller accesses and callbacks)
   * for a declared target, value, or class. Shared by declarations, `this.*`
   * accesses, and `<name>TargetConnected` / `<name>ValueChanged` callbacks.
   */
  memberReferences(session: ProjectSession, path: string, source: string,
    kind: 'target' | 'value' | 'class', name: string): FrontendTarget[] {
    const controller = this.ownedController(session, path);
    if (!controller) { return []; }
    const info = stimulusSourceOf(session, path, source);
    const bindings = this.bindingsFor(session, controller);
    const list = lookupBindingList(kind === 'target' ? bindings.targets : kind === 'value' ? bindings.values : bindings.classes, name);
    const useRanges = stimulusMemberUseRanges(info, kind, name);
    return [
      ...list.map((entry): FrontendTarget => ({ projectPath: entry.projectPath, range: entry.range, label: `Stimulus ${kind} binding` })),
      ...useRanges.map((range): FrontendTarget => ({ projectPath: path, range, label: `Stimulus ${kind} use` })),
    ];
  }

  private staticKeywordQuery(info: StimulusSource, name: string, range: { start: number; end: number }): FrontendQuery {
    const existing = new Set(info.staticDeclarations.map((decl) => decl.kind));
    const onExisting = existing.has(name as StimulusStaticKind);
    const candidates: FrontendCandidate[] = (Object.keys(STATIC_SPECS) as StimulusStaticKind[])
      .filter((kind) => !existing.has(kind))
      .map((kind) => ({
        name: kind,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: STATIC_SPECS[kind].label,
        kind: kind === 'afterLoad' ? vscode.CompletionItemKind.Method : vscode.CompletionItemKind.Property,
        documentation: STATIC_SPECS[kind].documentation,
        docSection: STATIC_SPECS[kind].docSection,
        insertText: new vscode.SnippetString(STATIC_SPECS[kind].snippet),
      }));
    const spec = onExisting ? STATIC_SPECS[name as StimulusStaticKind] : undefined;
    return {
      name,
      range,
      candidates,
      ...(spec ? { documentation: `${spec.label}\n\n${spec.documentation}`, docSection: spec.docSection } : {}),
    };
  }

  private memberDeclarationQuery(session: ProjectSession, controller: StimulusController, info: StimulusSource,
    kind: 'target' | 'value' | 'class', name: string, range: { start: number; end: number }): FrontendQuery {
    const bindings = this.bindingsFor(session, controller);
    const map = kind === 'target' ? bindings.targets : kind === 'value' ? bindings.values : bindings.classes;
    const declaredMembers = kind === 'target' ? info.targets : kind === 'value' ? info.values : info.classes;
    const declaredSet = new Set(declaredMembers.map((entry) => canonicalKey(entry.name)));

    // Suggest names templates already bind for this controller that are not yet declared.
    const candidates: FrontendCandidate[] = [];
    for (const [boundName, entries] of map) {
      const camel = toCamelCase(boundName);
      const suggestedName = kind === 'class' ? boundName : camel;
      if (declaredSet.has(canonicalKey(suggestedName)) && suggestedName !== name) { continue; }
      const files = uniqueFiles(entries);
      candidates.push({
        name: suggestedName,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: `Bound in ${files.length === 1 ? files[0]! : `${files.length} files`}`,
        kind: vscode.CompletionItemKind.Property,
        documentation: `Bound in ${files.join(', ')} for controller "${controller.name}".`,
        docSection: kind === 'target' ? 'targets' : kind === 'value' ? 'values' : 'css-classes',
        ...(kind === 'value' ? { insertText: new vscode.SnippetString(`${suggestedName}: \${1|String,Number,Boolean,Array,Object|}`) } : {}),
      });
    }

    const declared = declaredMembers.find((entry) => entry.name === name);
    const matchedBindings = name.length > 0 ? lookupBindingList(map, name) : [];
    const targets: FrontendTarget[] = matchedBindings.map((entry) => ({
      projectPath: entry.projectPath,
      range: entry.range,
      label: `Stimulus ${kind} binding`,
    }));
    const useRanges = name.length > 0 ? stimulusMemberUseRanges(info, kind, name) : [];
    const references: FrontendTarget[] = [
      ...targets,
      ...useRanges.map((useRange): FrontendTarget => ({
        projectPath: controller.projectPath,
        range: useRange,
        label: `Stimulus ${kind} use`,
      })),
    ];
    const declarations: FrontendTarget[] = declared
      ? [{ projectPath: controller.projectPath, range: declared.range, label: `Declared in ${controller.name}` }]
      : [];

    const docSection: StimulusDocSection = kind === 'target' ? 'targets' : kind === 'value' ? 'values' : 'css-classes';
    const documentation = name.length > 0
      ? describeMemberDeclaration(session, this.sessions, controller, kind, name, declared, matchedBindings)
      : undefined;

    return {
      name,
      range,
      candidates,
      targets,
      references,
      declarations,
      ...(documentation ? { documentation, markdown: true, docSection } : {}),
    };
  }

  private valueTypeQuery(valueName: string, name: string, range: { start: number; end: number }): FrontendQuery {
    const candidates: FrontendCandidate[] = STIMULUS_VALUE_TYPES.map((typeName) => {
      const documentation = VALUE_TYPE_DOCS[typeName];
      return {
        name: typeName,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: `Stimulus value type · ${valueName}`,
        kind: vscode.CompletionItemKind.Class,
        ...(documentation === undefined ? {} : { documentation }),
        docSection: 'values',
      };
    });
    const doc = VALUE_TYPE_DOCS[name];
    return {
      name,
      range,
      candidates,
      ...(doc ? { documentation: `Stimulus value type ${name} for "${valueName}".\n\n${doc}`, docSection: 'values' as const } : {}),
    };
  }

  private valueOptionQuery(valueName: string, name: string, range: { start: number; end: number }): FrontendQuery {
    const candidates: FrontendCandidate[] = Object.entries(VALUE_OPTION_DOCS).map(([key, spec]) => ({
      name: key,
      projectPath: '',
      range: { start: 0, end: 0 },
      label: `Stimulus value option · ${valueName}`,
      kind: vscode.CompletionItemKind.Property,
      documentation: spec.documentation,
      docSection: 'values',
      insertText: new vscode.SnippetString(spec.snippet),
    }));
    const spec = VALUE_OPTION_DOCS[name];
    return {
      name,
      range,
      candidates,
      ...(spec ? { documentation: `Stimulus value option "${name}" for "${valueName}".\n\n${spec.documentation}`, docSection: 'values' as const } : {}),
    };
  }

  private lifecycleQuery(name: 'initialize' | 'connect' | 'disconnect', range: { start: number; end: number }): FrontendQuery {
    const spec = LIFECYCLE_DOCS[name];
    return {
      name,
      range,
      candidates: [],
      documentation: `${spec.label} · ${name}()\n\n${spec.documentation}`,
      docSection: 'lifecycle-callbacks',
    };
  }

  private actionMethodQuery(session: ProjectSession, controller: StimulusController,
    name: string, range: { start: number; end: number }): FrontendQuery | undefined {
    const bindings = this.bindingsFor(session, controller).actions.get(name) ?? [];
    if (bindings.length === 0) { return undefined; }

    const targets: FrontendTarget[] = bindings.map((entry) => ({
      projectPath: entry.projectPath,
      range: entry.range,
      label: `Stimulus action · ${controller.name}#${name}`,
    }));
    const files = uniqueFiles(bindings);
    const events = [...new Set(bindings.map((entry) => entry.event ?? entry.defaultEvent).filter((e): e is string => !!e))];
    const eventNote = events.length ? `**Events:** ${events.map((e) => inlineCode(e)).join(', ')}\n\n` : '';
    return {
      name,
      range,
      candidates: [],
      targets,
      references: targets,
      declarations: [{ projectPath: controller.projectPath, range, label: `${controller.name}#${name}` }],
      documentation: `$(symbol-event) **Stimulus action** · ${inlineCode(`${controller.name}#${name}()`)}\n\n---\n\n${eventNote}**Bound in:**\n${fileLinkList(session, files)}\n\n*Use Find All References to open every template binding.*`,
      markdown: true,
      docSection: 'actions',
    };
  }

  private dispatchQuery(session: ProjectSession, controller: StimulusController,
    dispatch: StimulusDispatch): FrontendQuery {
    const composed = dispatch.defaultPrefix ? `${controller.name}:${dispatch.name}` : undefined;
    const listeners = composed ? (this.bindingsFor(session, controller).eventListeners.get(composed) ?? []) : [];
    const targets: FrontendTarget[] = listeners.map((entry) => ({
      projectPath: entry.projectPath,
      range: entry.range,
      label: `Event listener · ${composed}`,
    }));
    const files = uniqueFiles(listeners);
    const summary = composed
      ? `$(symbol-event) **Stimulus event** · ${inlineCode(composed)}\n\n`
        + `Dispatched from ${inlineCode(controller.name)}.\n\n`
        + codeBlock('html', `data-action="${composed}@window->other#handle"`)
        + (files.length
          ? `\n\n---\n\n**Listened in:**\n${fileLinkList(session, files)}\n\n*Use Find All References to open listeners.*`
          : '\n\n*No template listener for this event was found in the project.*')
      : `$(symbol-event) **Stimulus event** · ${inlineCode(dispatch.name)}\n\n`
        + 'Dispatched with a custom `prefix` option; the composed event name is determined at runtime.';
    return {
      name: dispatch.name,
      range: dispatch.range,
      candidates: [],
      targets,
      references: targets,
      declarations: [{ projectPath: controller.projectPath, range: dispatch.range, label: `Dispatched in ${controller.name}` }],
      documentation: summary,
      markdown: true,
      docSection: 'actions',
    };
  }

  private actionParamQuery(session: ProjectSession, controller: StimulusController,
    name: string, range: { start: number; end: number }): FrontendQuery | undefined {
    const map = this.bindingsFor(session, controller).params;
    const candidates: FrontendCandidate[] = [];
    for (const [paramName, entries] of map) {
      const files = uniqueFiles(entries);
      candidates.push({
        name: paramName,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: `Stimulus action param · ${controller.name}`,
        kind: vscode.CompletionItemKind.Property,
        documentation: `Read from data-${controller.name}-${stimulusHtmlName(paramName)}-param.\n\nBound in: ${files.join(', ')}.`,
        docSection: 'actions',
      });
    }
    const matched = name.length > 0 ? (map.get(name) ?? []) : [];
    if (candidates.length === 0 && matched.length === 0) { return undefined; }
    const targets: FrontendTarget[] = matched.map((entry) => ({
      projectPath: entry.projectPath,
      range: entry.range,
      label: `Action parameter · ${name}`,
    }));
    const files = uniqueFiles(matched);
    const documentation = matched.length > 0
      ? `$(symbol-parameter) **Stimulus action parameter** · ${inlineCode(`event.params.${name}`)}\n\n`
        + codeBlock('html', `data-${controller.name}-${stimulusHtmlName(name)}-param="..."`)
        + `\n\n---\n\n**Bound in:**\n${fileLinkList(session, files)}\n\n*Use Find All References to open bindings.*`
      : undefined;
    return {
      name,
      range,
      candidates,
      targets,
      references: targets,
      ...(documentation ? { documentation, markdown: true, docSection: 'actions' as const } : {}),
    };
  }

  private classBodyMemberQuery(session: ProjectSession, controller: StimulusController, info: StimulusSource,
    name: string, range: { start: number; end: number }): FrontendQuery | undefined {
    const existingMethods = new Set([
      ...info.actions.map((m) => m.name),
      ...info.lifecycleCallbacks.map((m) => m.name),
      ...info.memberCallbacks.map((m) => m.name),
      ...info.outletCallbacks.map((m) => m.name),
    ]);
    const candidates: FrontendCandidate[] = [];

    for (const hook of ['initialize', 'connect', 'disconnect'] as const) {
      if (existingMethods.has(hook)) { continue; }
      candidates.push({
        name: hook,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: LIFECYCLE_DOCS[hook].label,
        kind: vscode.CompletionItemKind.Method,
        documentation: LIFECYCLE_DOCS[hook].documentation,
        docSection: 'lifecycle-callbacks',
        insertText: new vscode.SnippetString(LIFECYCLE_DOCS[hook].snippet),
      });
    }

    for (const target of info.targets) {
      for (const suffix of ['TargetConnected', 'TargetDisconnected'] as const) {
        const method = `${target.name}${suffix}`;
        if (existingMethods.has(method)) { continue; }
        const verb = suffix === 'TargetConnected' ? 'connects to' : 'disconnects from';
        candidates.push({
          name: method,
          projectPath: '',
          range: { start: 0, end: 0 },
          label: `Stimulus target callback · ${target.name}`,
          kind: vscode.CompletionItemKind.Method,
          documentation: `Called when a "${target.name}" target element ${verb} the DOM.`,
          docSection: 'targets',
          insertText: new vscode.SnippetString(`${method}(element) {\n\t$0\n}`),
        });
      }
    }

    for (const value of info.values) {
      const method = `${value.name}ValueChanged`;
      if (existingMethods.has(method)) { continue; }
      candidates.push({
        name: method,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: `Stimulus value callback · ${value.name}`,
        kind: vscode.CompletionItemKind.Method,
        documentation: `Called when the "${value.name}" value is initialized or changes.`,
        docSection: 'values',
        insertText: new vscode.SnippetString(`${method}(value, previousValue) {\n\t$0\n}`),
      });
    }

    for (const outlet of info.outlets) {
      const stem = stimulusOutletStem(outlet.name);
      for (const suffix of ['OutletConnected', 'OutletDisconnected'] as const) {
        const method = `${stem}${suffix}`;
        if (existingMethods.has(method)) { continue; }
        const verb = suffix === 'OutletConnected' ? 'connects' : 'disconnects';
        candidates.push({
          name: method,
          projectPath: '',
          range: { start: 0, end: 0 },
          label: `Stimulus outlet callback · ${outlet.name}`,
          kind: vscode.CompletionItemKind.Method,
          documentation: `Called when a connected "${outlet.name}" outlet controller ${verb}.`,
          docSection: 'outlets',
          insertText: new vscode.SnippetString(`${method}(outlet, element) {\n\t$0\n}`),
        });
      }
    }

    const bindings = this.bindingsFor(session, controller);
    for (const [actionName, entries] of bindings.actions) {
      if (existingMethods.has(actionName)) { continue; }
      const files = uniqueFiles(entries);
      candidates.push({
        name: actionName,
        projectPath: '',
        range: { start: 0, end: 0 },
        label: `Unimplemented action · bound in ${files.length === 1 ? files[0]! : `${files.length} files`}`,
        kind: vscode.CompletionItemKind.Method,
        documentation: `Bound as ${controller.name}#${actionName} in ${files.join(', ')}, but not yet declared in this controller.`,
        docSection: 'actions',
        insertText: new vscode.SnippetString(`${actionName}(event) {\n\t$0\n}`),
      });
    }

    if (candidates.length === 0) { return undefined; }
    return { name, range, candidates };
  }

  private controllerClassQuery(session: ProjectSession, controller: StimulusController,
    range: { start: number; end: number }): FrontendQuery {
    const mounts = this.bindingsFor(session, controller).mounts;
    const targets: FrontendTarget[] = mounts.map((entry) => ({
      projectPath: entry.projectPath,
      range: entry.range,
      label: `Controller mount · ${controller.name}`,
    }));
    const files = uniqueFiles(mounts);
    const mountSummary = files.length
      ? `---\n\n**Mounted in:**\n${fileLinkList(session, files)}\n\n*Use Find All References to open mounts.*`
      : '*No template mount found in the project yet.*';
    return {
      name: controller.name,
      range,
      candidates: [],
      targets,
      references: targets,
      declarations: [{ projectPath: controller.projectPath, range, label: `Stimulus controller · ${controller.name}` }],
      documentation: `$(symbol-class) **Stimulus controller** · ${inlineCode(controller.name)}\n\n`
        + codeBlock('html', `data-controller="${controller.name}"`) + '\n\n'
        + codeBlock('twig', `{{ stimulus_controller('${controller.name}') }}`) + '\n\n'
        + mountSummary,
      markdown: true,
      docSection: 'controllers',
    };
  }

  private ownedController(session: ProjectSession, path: string): StimulusController | undefined {
    return session.frontend.controllers.find((entry) =>
      entry.projectPath === path && this.sessions.owns(session, entry.projectPath));
  }

  /**
   * Collects every binding across the project targeting this controller, plus
   * listeners for events this controller dispatches.
   */
  private bindingsFor(session: ProjectSession, controller: StimulusController): ControllerBindings {
    const controllers = session.frontend.controllers.filter((entry) => this.sessions.owns(session, entry.projectPath));
    const index = frontendIndex(this.sessions, session);
    const result: ControllerBindings = {
      mounts: [],
      targets: new Map(),
      values: new Map(),
      classes: new Map(),
      actions: new Map(),
      params: new Map(),
      eventListeners: new Map(),
    };
    const eventPrefix = `${controller.name}:`;

    for (const file of index.all()) {
      for (const ref of file.scan.references) {
        if (ref.kind === 'event' && ref.name.startsWith(eventPrefix)) {
          pushBinding(result.eventListeners, ref.name, { projectPath: file.projectPath, range: ref.range, name: ref.name });
          continue;
        }
        if (ref.kind === 'actionParam') {
          const owner = longestPrefixController(controllers, ref.name);
          if (owner?.name === controller.name) {
            const paramName = toCamelCase(ref.name.slice(controller.name.length + 1));
            if (paramName.length > 0) {
              pushBinding(result.params, paramName, { projectPath: file.projectPath, range: ref.range, name: paramName });
            }
          }
          continue;
        }
        const owner = controllerForReference(ref, controllers);
        if (owner?.name !== controller.name) { continue; }
        if (ref.kind === 'controller') {
          result.mounts.push({ projectPath: file.projectPath, range: ref.range, name: ref.name });
          continue;
        }
        if (ref.kind === 'target' || ref.kind === 'value' || ref.kind === 'class' || ref.kind === 'action') {
          const split = stimulusMemberName(ref, controllers);
          if (split.name.length === 0) { continue; }
          const binding: ControllerBinding = {
            projectPath: file.projectPath,
            range: split.range,
            name: split.name,
            ...(ref.event === undefined ? {} : { event: ref.event }),
            ...(ref.defaultEvent === undefined ? {} : { defaultEvent: ref.defaultEvent }),
          };
          const bucket = ref.kind === 'target' ? result.targets
            : ref.kind === 'value' ? result.values
              : ref.kind === 'class' ? result.classes : result.actions;
          pushBinding(bucket, split.name, binding);
        }
      }
    }
    return result;
  }
}

function describeMemberDeclaration(session: ProjectSession, sessions: SessionManager,
  controller: StimulusController, kind: 'target' | 'value' | 'class', name: string,
  declared: StimulusMember | undefined, bindings: readonly ControllerBinding[]): string {
  const htmlName = stimulusHtmlName(name);
  const files = uniqueFiles(bindings);
  const lines: string[] = [];

  if (kind === 'target') {
    const props = stimulusTargetProperties(name).map((p) => `this.${p}`);
    lines.push(`$(target) **Stimulus target** ${inlineCode(name)} · ${inlineCode(controller.name)}`);
    lines.push(codeBlock('ts', `${props.join('\n')}\n// Callbacks: ${name}TargetConnected(element), ${name}TargetDisconnected(element)`));
    lines.push(codeBlock('html', `data-${controller.name}-target="${name}"`) + '\n\n' + codeBlock('twig', `{{ stimulus_target('${controller.name}', '${name}') }}`));
  } else if (kind === 'value') {
    const props = stimulusValueProperties(name).map((p) => `this.${p}`);
    const val = declared as StimulusValue | undefined;
    const shape = val?.type !== undefined || val?.defaultText !== undefined
      ? `${val.type ?? 'Untyped'}${val.defaultText === undefined ? '' : `, default ${val.defaultText}`}`
      : undefined;
    lines.push(`$(symbol-variable) **Stimulus value** ${inlineCode(name)} · ${inlineCode(controller.name)}${shape ? ` *(${escapeMarkdown(shape)})*` : ''}`);
    lines.push(codeBlock('ts', `${props.join('\n')}\n// Callback: ${name}ValueChanged(value, previousValue)`));
    lines.push(codeBlock('html', `data-${controller.name}-${htmlName}-value="..."`) + '\n\n' + codeBlock('twig', `{{ stimulus_controller('${controller.name}', { ${name}: ... }) }}`));
    const routes = frontendIndex(sessions, session).routesForValue(
      controller.projectPath, name, session.frontend.routes, session.frontend.controllers);
    if (routes.length) {
      lines.push(`**Bound routes:** ${routes.map((r) => `${inlineCode(r.name)} (${inlineCode(r.path)})`).join(', ')}`);
    }
  } else {
    const props = stimulusClassProperties(name).map((p) => `this.${p}`);
    lines.push(`$(symbol-color) **Stimulus CSS class** ${inlineCode(name)} · ${inlineCode(controller.name)}`);
    lines.push(`${inlineCode(name)} is a logical class slot, not a literal CSS class name. The template supplies the actual CSS class(es).`);
    lines.push(codeBlock('ts', props.join('\n')));
    lines.push(codeBlock('html', `data-${controller.name}-${htmlName}-class="..."`) + '\n\n' + codeBlock('twig', `{{ stimulus_controller('${controller.name}', {}, { '${name}': '...' }) }}`));
  }

  lines.push('---');
  lines.push(files.length
    ? `**Bound in:**\n${fileLinkList(session, files)}\n\n*Use Ctrl+Click or Find All References to open bindings.*`
    : `*No page binds this ${kind} yet.*`);
  return lines.join('\n\n');
}

function lookupBindingList(map: ReadonlyMap<string, ControllerBinding[]>, name: string): ControllerBinding[] {
  const canonical = canonicalKey(name);
  const combined: ControllerBinding[] = [];
  for (const [key, entries] of map) {
    if (canonicalKey(key) === canonical) { combined.push(...entries); }
  }
  return combined;
}

function canonicalKey(name: string): string {
  return stimulusHtmlName(name).replaceAll('_', '-').toLowerCase();
}

function toCamelCase(name: string): string {
  return name.replace(/[-_](\w)/g, (_, letter: string) => letter.toUpperCase());
}

function longestPrefixController(controllers: readonly StimulusController[], name: string): StimulusController | undefined {
  let best: StimulusController | undefined;
  for (const controller of controllers) {
    if (name.startsWith(`${controller.name}-`) && (best === undefined || controller.name.length > best.name.length)) {
      best = controller;
    }
  }
  return best;
}

function pushBinding(map: Map<string, ControllerBinding[]>, key: string, binding: ControllerBinding): void {
  const list = map.get(key);
  if (list) { list.push(binding); } else { map.set(key, [binding]); }
}

function uniqueFiles(bindings: readonly ControllerBinding[]): string[] {
  return [...new Set(bindings.map((entry) => entry.projectPath))];
}
