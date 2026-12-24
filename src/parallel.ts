/**
 * A build of every file, shared out between threads.
 *
 * Reading a file, checking it and writing its Luau take most of a build, and
 * what comes of them is plain data: the same `KeptFile` a build leaves on disk
 * for the next one. So each thread does some of the files, and the build goes
 * on as if an earlier one had left it the rest (`build` in bundle.ts):
 *
 *   1. each thread reads some of the files (`FileFacts`), and the build finds
 *      out from them what imports what;
 *   2. each checks and lowers some of the files, reading what those import
 *      from the declarations, as a cached build does.
 *
 * A thread that fails in any way leaves the whole to the build's own thread:
 * this can make a build faster, and never fail one.
 */
import { existsSync, statSync } from "node:fs"
import { availableParallelism, freemem } from "node:os"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import type { BundleOptions } from "./bundle.js"
import type { Kept, KeptLowering, KeptProblem, World } from "./cache.js"
import type { FileFacts } from "./dependencies.js"

/** What a thread is asked for. */
export type Task =
    | { readonly kind: "facts"; readonly files: readonly string[]; readonly noLib: boolean | undefined; readonly options: BundleOptions; readonly folder: string | undefined }
    | { readonly kind: "part"; readonly options: BundleOptions; readonly folder: string | undefined; readonly checking: boolean; readonly part: Part }

/** Some of a build's files, and what is known of all of them. */
export interface Part {
    /** The files to do. */
    readonly files: readonly string[]
    /** Every file the build starts from. */
    readonly entries: readonly string[]
    readonly facts: Readonly<Record<string, FileFacts>>
    /** Where each file's imports lead, by specifier; `null` for nowhere. */
    readonly targets: Targets
    /** Names the shared helpers have already been given. */
    readonly helpers: Kept["helpers"]
    /** The result is to be kept on disk, which takes more of it. */
    readonly keep: boolean
}

export type Targets = Readonly<Record<string, Readonly<Record<string, string | null>>>>

export interface PartFile {
    readonly problems: readonly KeptProblem[]
    /** What lowering it reported, any of which stops the build. */
    readonly moduleProblems: readonly KeptProblem[]
    readonly lowered: KeptLowering
}

export interface PartResult {
    readonly world: World
    readonly helpers: Kept["helpers"]
    readonly inputs: readonly string[]
    readonly files: Readonly<Record<string, PartFile>>
}

export type Reply = { readonly result: unknown } | { readonly error: string }

/** Source text, in bytes, below which starting threads costs more than they
 *  save. */
const WORTH_SHARING = 1_200_000

/** More threads than this hardly take less time — each works out for itself
 *  the types its files share with the others' — and take as much memory again. */
const MOST_THREADS = 4

/** What a thread may come to hold, in bytes. Where that is not free the system
 *  starts swapping, and the build takes several times as long as in one. */
const THREAD_MEMORY = 800 * 2 ** 20

const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0

export class Team {
    private constructor(private readonly workers: readonly Worker[]) {}

    /** Threads for `files`, if there is enough in them, and the processors and
     *  the memory to run them. */
    static for(files: readonly string[]): Team | undefined {
        const count = Math.min(MOST_THREADS, Math.floor(availableParallelism() / 2), Math.floor(freemem() / THREAD_MEMORY))
        if (count < 2 || files.reduce((size, file) => size + sizeOf(file), 0) < WORTH_SHARING) return undefined
        // Beside this file, which is `.ts` when the sources themselves are run.
        const script = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url)
        if (!existsSync(fileURLToPath(script))) return undefined
        try {
            // Most of what a check makes is garbage at once: with room for
            // it, far less of it is copied before it is.
            return new Team(Array.from({ length: count }, () => new Worker(script, { resourceLimits: { maxYoungGenerationSizeMb: 96 } })))
        } catch {
            return undefined
        }
    }

    /** What can be read of each of `files`. Without the ones that have
     *  problems: those are the build's own to report. */
    async facts(files: readonly string[], noLib: boolean | undefined, options: BundleOptions, folder: string | undefined): Promise<ReadonlyMap<string, FileFacts>> {
        const found = await this.all(shares(files, this.workers.length, sizeOf)
            .map((some): Task => ({ kind: "facts", files: some, noLib, options, folder }))) as [string, FileFacts][][] | undefined
        return new Map(found?.flat())
    }

    /** Check and lower `files`, each of which comes after the ones it imports.
     *  `fresh` gives a name nothing in the project has. */
    async run(
        files: readonly string[],
        job: { readonly options: BundleOptions; readonly folder: string | undefined; readonly checking: boolean; readonly part: Omit<Part, "files"> },
        fresh: (base: string) => string,
    ): Promise<PartResult | undefined> {
        const { part } = job
        const tasks = shares(files, this.workers.length, file => part.facts[file].text.length)
            .map((some): Task => ({ ...job, kind: "part", part: { ...part, files: some } }))
        const results = await this.all(tasks) as PartResult[] | undefined
        if (!results) return undefined
        // Each thread named the helpers it met by itself. Two that gave one
        // name to different helpers, or one helper two names, cannot both be
        // right: those files are lowered again, with the names decided.
        const names = new Map(part.helpers)
        const taken = new Set(names.values())
        for (const { helpers } of results) {
            for (const [key, name] of helpers) {
                if (names.has(key)) continue
                const given = taken.has(name) ? fresh(name) : name
                names.set(key, given)
                taken.add(given)
            }
        }
        const helpers = [...names]
        const again = results.map(r => r.helpers.some(([key, name]) => names.get(key) !== name))
        if (again.includes(true)) {
            const redone = await this.all(tasks.map((task, i) => (again[i] && task.kind === "part" ? { ...task, part: { ...task.part, helpers } } : undefined))) as
                (PartResult | undefined)[] | undefined
            if (!redone) return undefined
            for (const [i, result] of redone.entries()) {
                if (!result) continue
                if (result.helpers.some(([key, name]) => names.get(key) !== name)) return undefined
                results[i] = result
            }
        }
        const [{ world }] = results
        if (results.some(r => r.world.libraries !== world.libraries)) return undefined
        const done: PartResult = {
            world: { ...world, reads: Object.assign({}, ...results.map(r => r.world.reads)) as World["reads"] },
            helpers,
            inputs: [...new Set(results.flatMap(r => r.inputs))],
            files: Object.assign({}, ...results.map(r => r.files)) as PartResult["files"],
        }
        return files.every(file => done.files[file]) ? done : undefined
    }

    close(): void {
        for (const worker of this.workers) void worker.terminate()
    }

    /** Each task's answer, the first from the first thread; `undefined` if any
     *  failed. */
    private async all(tasks: readonly (Task | undefined)[]): Promise<unknown[] | undefined> {
        try {
            return await Promise.all(tasks.map((task, i) => task && ask(this.workers[i], task)))
        } catch {
            return undefined
        }
    }
}

function ask(worker: Worker, task: Task): Promise<unknown> {
    return new Promise((done, fail) => {
        const stop = (): void => {
            worker.off("message", answered)
            worker.off("error", failed)
            worker.off("exit", failed)
        }
        const answered = (reply: Reply): void => {
            stop()
            if ("error" in reply) fail(new Error(reply.error))
            else done(reply.result)
        }
        const failed = (): void => {
            stop()
            fail(new Error("A build thread ended"))
        }
        worker.on("message", answered)
        worker.on("error", failed)
        worker.on("exit", failed)
        worker.postMessage(task)
    })
}

/** `files` in at most `count` runs of about the same size, in order: files
 *  near each other import much the same. */
function shares(files: readonly string[], count: number, size: (file: string) => number): string[][] {
    const sizes = files.map(size)
    const whole = sizes.reduce((sum, n) => sum + n, 0) || 1
    const out: string[][] = Array.from({ length: count }, () => [])
    let before = 0
    files.forEach((file, i) => {
        out[Math.min(count - 1, Math.floor((before + sizes[i] / 2) / whole * count))].push(file)
        before += sizes[i]
    })
    return out.filter(some => some.length)
}
