import { execFile, type ChildProcess } from 'node:child_process';

import * as vscode from 'vscode';

import type { ConsoleResult, ConsoleRunner } from '@wicker/core';

/**
 * How long a console command may take before it is abandoned.
 *
 * Opening a project boots the kernel six times at once, and on a container
 * or a remote machine with a cold cache that took longer than the fifteen
 * seconds this used to be. Every answer was killed and reported as a
 * failure, and a retry a moment later, against the cache those runs had
 * warmed, succeeded: a console that seemed unreachable until refreshed. The
 * tree no longer waits for the answers, so waiting longer for them costs
 * nothing but a row saying so.
 */
const TIMEOUT_MS = 60_000;

/** Output cap, so a runaway command cannot exhaust memory. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** The command used when none is configured. */
const DEFAULT_COMMAND: readonly string[] = ['php', 'bin/console'];

/**
 * Runs `bin/console` as a child process.
 *
 * The command is configurable because PHP is not always where the editor is.
 * A common arrangement, and the one Wicker is developed against, has the
 * editor on a host with no PHP at all and the application inside a container,
 * which is reached with `docker exec <container> php bin/console`.
 */
export class ProcessConsoleRunner implements ConsoleRunner, vscode.Disposable {
  private readonly command: readonly string[];
  private readonly cwd: string;
  private disposed = false;
  /** Active child processes, killed on dispose so folder removal or deactivation leaves no orphans. */
  private readonly children = new Set<ChildProcess>();
  /**
   * Commands already running, so the same one is never spawned twice at once.
   *
   * Opening a project asks the console seven questions together, and two of
   * them are the same question: both the asset map and Stimulus discovery need
   * the project directory. Each answer costs a Symfony kernel boot, which on a
   * container or a remote machine is the slowest thing the extension does.
   *
   * In flight only. A finished answer is not kept, because the console is the
   * authority on a project that is still being edited.
   */
  private readonly running = new Map<string, Promise<ConsoleResult>>();

  /**
   * Builds a runner, or returns undefined when one must not be used.
   *
   * Declines when the feature is switched off, when the workspace is not
   * trusted, or when the project root is not on a local `file:` scheme.
   *
   * The wait is settable so a test can see a command run out of time without
   * waiting a minute for it.
   */
  static create(projectRoot: string, timeoutMs = TIMEOUT_MS, scheme = 'file'): ProcessConsoleRunner | undefined {
    if (scheme !== 'file') {
      return undefined;
    }
    const settings = vscode.workspace.getConfiguration('wicker');
    if (!settings.get<boolean>('console.enabled', true)) {
      return undefined;
    }
    if (!vscode.workspace.isTrusted) {
      return undefined;
    }

    const configured: unknown = settings.get('console.command', []);
    const validated = parseConfiguredCommand(configured);
    return new ProcessConsoleRunner(validated.command, projectRoot, timeoutMs, validated.error);
  }

  private readonly configError: string | undefined;

  private constructor(command: readonly string[], cwd: string, private readonly timeoutMs: number, configError?: string) {
    this.command = command;
    this.cwd = cwd;
    this.configError = configError;
  }

  /** A readable form of the command, for status messages. */
  describe(): string {
    return this.command.join(' ');
  }

  /** Stable key identifying this runner's executable, arguments, and timeout. */
  configurationKey(): string {
    return JSON.stringify([this.command, this.timeoutMs, this.configError ?? '']);
  }

  /** Kills any in-flight child processes (and their subtrees) so teardown leaves no orphans. */
  dispose(): void {
    this.disposed = true;
    for (const child of this.children) {
      killProcessTree(child);
    }
    this.children.clear();
    this.running.clear();
  }

  run(args: readonly string[]): Promise<ConsoleResult> {
    if (this.disposed) {
      return Promise.resolve({ ok: false, stdout: '', error: 'console runner disposed' });
    }
    if (this.configError !== undefined) {
      return Promise.resolve({ ok: false, stdout: '', error: this.configError });
    }
    const key = JSON.stringify(args);
    const found = this.running.get(key);
    if (found !== undefined) { return found; }
    const started = this.spawn(args).finally(() => this.running.delete(key));
    this.running.set(key, started);
    return started;
  }

  private spawn(args: readonly string[]): Promise<ConsoleResult> {
    const [executable, ...leading] = this.command;
    if (executable === undefined || executable.trim().length === 0) {
      return Promise.resolve({ ok: false, stdout: '', error: 'no console command configured' });
    }

    return new Promise<ConsoleResult>((resolve) => {
      try {
        const child = execFile(
          executable,
          [...leading, ...args],
          {
            cwd: this.cwd,
            timeout: this.timeoutMs,
            maxBuffer: MAX_OUTPUT_BYTES,
            windowsHide: true,
            // Not run through a shell: arguments are passed as a list, so a path
            // containing a space or a quote cannot change what is executed.
            shell: false,
          },
          (error, stdout, stderr) => {
            this.children.delete(child);
            if (this.disposed) {
              resolve({ ok: false, stdout, error: 'console runner disposed' });
              return;
            }
            if (error === null) {
              resolve({ ok: true, stdout, error: undefined });
              return;
            }
            if (error.killed) {
              killProcessTree(child);
            }
            // A non-zero exit still carries useful output sometimes, but the
            // caller cannot tell a partial result from a complete one, so a
            // failure is reported as a failure and the reason is preserved. A
            // command killed for running out of time has no output and no
            // exit code to explain itself with, so it is named as such rather
            // than as "Command failed", which reads as a broken console.
            resolve({
              ok: false,
              stdout,
              error: error.killed
                ? `no answer within ${this.timeoutMs / 1000} seconds`
                : firstLine(stderr) ?? error.message,
            });
          },
        );
        this.children.add(child);
      } catch (error) {
        resolve({
          ok: false,
          stdout: '',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
}

function parseConfiguredCommand(configured: unknown): { command: readonly string[]; error?: string } {
  if (configured === undefined || configured === null) {
    return { command: DEFAULT_COMMAND };
  }
  if (!Array.isArray(configured)) {
    return { command: DEFAULT_COMMAND, error: 'invalid wicker.console.command setting: expected an array of strings' };
  }
  if (configured.length === 0) {
    return { command: DEFAULT_COMMAND };
  }
  if (!configured.every((part): part is string => typeof part === 'string') || configured[0]!.trim().length === 0) {
    return { command: DEFAULT_COMMAND, error: 'invalid wicker.console.command setting: expected non-empty command strings' };
  }
  return { command: configured };
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform === 'win32') {
    try {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    } catch { /* Fall back to direct kill below. */ }
  }
  try { child.kill(); } catch { /* Process already exited. */ }
}

function firstLine(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed.split(/\r?\n/)[0];
}
