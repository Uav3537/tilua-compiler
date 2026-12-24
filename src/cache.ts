/**
 * What a build keeps on disk for the next one, so that it checks and lowers
 * only what changed since.
 *
 * For each file: its text, what the walk of imports read in it, the type
 * problems in it and, for a build that writes, the Luau it became: as text where
 * it is a file of the output, and as a tree where it goes in a bundle, which is
 * printed as a whole. Of a bundle the output is kept too, for when nothing
 * changed. A file is
 * done again when its text changed, when an import in it leads somewhere else,
 * or when what a file it reaches through its imports exports changed. The last
 * is not told from the types an earlier build found, which are not kept: the
 * text the file had is read beside the one it has now, and their exports
 * compared (`analyzeModules`).
 *
 * All of it holds only for the same tools, options and type libraries (`tool`,
 * `World`). Whatever cannot be read, or does not fit, is as if it were not
 * there: a cache can make a build faster, and never fail one.
 */
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { ProjectHost } from "@tilua/parser"
import type { Statement } from "luau-parser"
import type { BundleDiagnostic, BundleFile } from "./bundle.js"
import { stampOf, type FileFacts } from "./dependencies.js"
import type { Origin, SourceOrigin } from "./linemap.js"
import type { LowerEffects, ModuleInfo } from "./lower.js"

/** Raised when what is written changes shape. */
const FORMAT = 3

/** Each entry has a cache of its own, so a project's many scripts would leave
 *  one each: only the ones used last stay. */
const MOST_KEPT = 24

export interface KeptProblem {
    readonly message: string
    readonly line: number
    readonly column: number
    readonly severity?: "warning"
}

/** A file of a build. */
export interface KeptFile extends FileFacts {
    /** Read for its types alone: a definitions file, or what only one reaches. */
    readonly declaration: boolean
    /** Where each of its imports led, by specifier; `null` for nowhere. */
    readonly targets: Readonly<Record<string, string | null>>
    /** What it rests on through Luau modules and `require` (`Links.restsOn`). */
    readonly rests?: string
    /** The type checker's, before the file's directives have their say. */
    readonly problems: readonly KeptProblem[]
    readonly lowered?: KeptLowering
}

/** What lowering a file came to. */
export interface KeptLowering {
    readonly info: ModuleInfo
    readonly usesScriptArgs: boolean
    readonly shared: readonly string[]
    readonly dynamicImports: readonly string[]
    readonly effects: LowerEffects
    /** What it reads of the shared helpers (`helperReads`), for tree shaking. */
    readonly reads: readonly (readonly [string, readonly string[] | "all"])[]
    /** Its file of the output. Absent from a check, which makes none. */
    readonly output?: KeptOutput
    /** From an entry: the module as it goes in the bundle. */
    readonly bundled?: KeptBundled
}

export interface KeptBundled {
    /** Its statements (`packCode`). */
    readonly code: unknown
    readonly exportsName: string
    /** The files it brings into the bundle, by the modules' names, in order. */
    readonly needs: readonly (readonly [target: string, name: string, dynamic: boolean])[]
    /** What tree shaking had to say of it. */
    readonly shaken: string
}

/** A file of the output, in the parts that change for reasons of their own. */
export interface KeptOutput {
    /** What the host runs first. */
    readonly prelude: string
    readonly body: string
    /** Hands the line map to the runtime; empty without one. */
    readonly registration: string
    readonly ending: string
    /** Where each line of `body` was written: the line in it, counted from the
     *  end of `prelude`, then the source line, one pair after another. */
    readonly lines: readonly number[]
    /** What the registration calls the file. */
    readonly named: string
    /** Whether the host ran it as a script, which `ending` depends on. */
    readonly script: boolean
    /** The modules it requires by path, and the paths written in it. */
    readonly requires: readonly (readonly [target: string, path: string])[]
    readonly runtime: string
}

/** The type libraries a build read, and what they made of the project. */
export interface World {
    /** Which they are, with their options and the state of their files. */
    readonly libraries: string
    /** What their declarations read, by `host` call: the answer's hash. */
    readonly reads: Readonly<Record<string, string>>
    readonly problems: readonly (KeptProblem & { readonly file: string })[]
}

export interface Kept {
    readonly world: World
    /** The bundle table's name in the output. */
    readonly table: string
    /** The names the shared helpers were given. */
    readonly helpers: readonly (readonly [key: string, name: string])[]
    readonly files: Readonly<Record<string, KeptFile>>
    /** From an entry: the output. */
    readonly bundle?: {
        /** What it was made of. */
        readonly stamp: string
        readonly files: readonly (Omit<BundleFile, "lines"> & { readonly lines?: PackedLines })[]
        readonly modules: readonly string[]
        readonly diagnostics: readonly BundleDiagnostic[]
        /** What the entry returns, for what the bundle has as its value. */
        readonly returned?: { readonly asked: string; readonly statements: string[]; readonly value: string }
    }
}

/** The cache of one kind of build of one project. */
export class BuildCache {
    /** What the last build left, if it still applies. */
    readonly kept: Kept | undefined

    private constructor(private readonly path: string, private readonly tool: string) {
        this.kept = this.load()
    }

    /** `settings` is everything the build was asked for. Without a
     *  `node_modules` above `folder` there is nowhere to keep anything. */
    static open(folder: string, settings: unknown): BuildCache | undefined {
        const modules = nodeModulesOf(folder)
        if (modules === undefined) return undefined
        const asked = JSON.stringify([resolve(folder), settings])
        return new BuildCache(join(modules, ".cache", "tilua", `${hashOf(asked)}.json`), JSON.stringify([FORMAT, process.version, toolStamp(), asked]))
    }

    private load(): Kept | undefined {
        try {
            const read = JSON.parse(readFileSync(this.path, "utf8")) as { tool: string; kept: Kept }
            if (read.tool !== this.tool) return undefined
            const now = new Date()
            utimesSync(this.path, now, now)
            return read.kept
        } catch {
            return undefined
        }
    }

    save(kept: Kept): void {
        // Written whole or not at all: another build may be reading it.
        const partial = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}`
        try {
            mkdirSync(dirname(this.path), { recursive: true })
            writeFileSync(partial, JSON.stringify({ tool: this.tool, kept }))
            renameSync(partial, this.path)
        } catch {
            rmSync(partial, { force: true })
        }
        this.prune()
    }

    private prune(): void {
        try {
            const folder = dirname(this.path)
            const files = readdirSync(folder).filter(name => name.endsWith(".json")).map(name => join(folder, name))
            if (files.length <= MOST_KEPT) return
            const used = files.map(file => ({ file, at: statSync(file).mtimeMs })).sort((a, b) => b.at - a.at)
            for (const { file } of used.slice(MOST_KEPT)) rmSync(file, { force: true })
        } catch {
            // Another build is at it.
        }
    }
}

/** The key of a packed node that says which lines it was written on. */
const LINES = "@"

/** `statements` as plain data, each node with where it was written and without
 *  its own position, which nothing reads. `undefined` when there is something
 *  in them that JSON would not give back as it was. */
export function packCode(statements: readonly Statement[], origins: WeakMap<object, SourceOrigin>): unknown {
    let isWhole = true
    const pack = (value: unknown): unknown => {
        if (typeof value === "number") isWhole &&= Number.isFinite(value) && !Object.is(value, -0)
        if (!value || typeof value !== "object") {
            isWhole &&= typeof value !== "bigint"
            return value
        }
        if (Array.isArray(value)) {
            isWhole &&= !value.includes(undefined)
            return value.map(pack)
        }
        const out: Record<string, unknown> = {}
        for (const key in value) {
            if (key !== "line" && key !== "column") out[key] = pack((value as Record<string, unknown>)[key])
        }
        const origin = origins.get(value)
        if (origin) out[LINES] = [origin.line, origin.end]
        return out
    }
    const code = pack(statements)
    return isWhole ? code : undefined
}

/** What `packCode` packed, of the module at `file`: the same objects, which
 *  are kept again as they are. */
export function unpackCode(code: unknown, file: string, origins: WeakMap<object, SourceOrigin>): Statement[] {
    const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) return void value.forEach(visit)
        const node = value as Record<string, unknown>
        for (const key in node) if (key !== LINES) visit(node[key])
        const lines = node[LINES] as [number, number] | undefined
        if (lines) origins.set(node, { file, line: lines[0], end: lines[1] })
    }
    visit(code)
    return code as Statement[]
}

export interface PackedLines {
    readonly files: readonly string[]
    /** A line, the place of its file in `files` and the line there, one after another. */
    readonly lines: readonly number[]
}

export function packLines(map: ReadonlyMap<number, Origin>): PackedLines {
    const files = new Map<string, number>()
    const lines: number[] = []
    for (const [line, origin] of map) {
        if (!files.has(origin.file)) files.set(origin.file, files.size)
        lines.push(line, files.get(origin.file)!, origin.line)
    }
    return { files: [...files.keys()], lines }
}

export function unpackLines({ files, lines }: PackedLines): Map<number, Origin> {
    const map = new Map<number, Origin>()
    for (let i = 0; i < lines.length; i += 3) map.set(lines[i], { file: files[lines[i + 1]], line: lines[i + 2] })
    return map
}

export const hashOf = (text: string): string => createHash("sha1").update(text).digest("hex")

function nodeModulesOf(folder: string): string | undefined {
    for (let at = resolve(folder); ; at = dirname(at)) {
        const modules = join(at, "node_modules")
        if (statSync(modules, { throwIfNoEntry: false })?.isDirectory()) return modules
        if (dirname(at) === at) return undefined
    }
}

let tool: string | undefined

/** The state of the compiler's own files, and of the parsers it runs on. */
function toolStamp(): string {
    if (tool !== undefined) return tool
    const here = dirname(fileURLToPath(import.meta.url))
    const require = createRequire(import.meta.url)
    const found = ["@tilua/parser", "luau-parser", "@tilua/luau-interop"].map(name => {
        const file = require.resolve(name)
        return [file, stampOf(file)]
    })
    return (tool = JSON.stringify([filesIn(here), filesIn(join(here, "..", "runtime")), found]))
}

/** Every file under `folder` with its stamp, but in `node_modules`. */
function filesIn(folder: string): [string, string | undefined][] {
    return readdirSync(folder, { withFileTypes: true }).flatMap((item): [string, string | undefined][] => {
        const path = join(folder, item.name)
        if (item.isDirectory()) return item.name === "node_modules" || item.name.startsWith(".") ? [] : filesIn(path)
        return [[path, stampOf(path)]]
    })
}

/** The state of the packages `files` are in: what a library's JavaScript
 *  reads by itself is not known, so any file of its package counts. */
export function packagesStamp(files: readonly string[]): string {
    const folders = new Set(files.map(file => {
        for (let at = dirname(file); ; at = dirname(at)) {
            if (stampOf(join(at, "package.json")) !== undefined) return at
            if (dirname(at) === at) return undefined
        }
    }))
    return JSON.stringify([...folders].map(folder => folder !== undefined && filesIn(folder)))
}

/** `host`, noting in `reads` what each call answered. */
export function notingHost(host: ProjectHost, reads: Record<string, string>): ProjectHost {
    const noted = <T>(call: string, path: string, answer: T): T => {
        reads[`${call}:${resolve(path)}`] = hashOf(JSON.stringify(answer) ?? "")
        return answer
    }
    return {
        readFile: path => noted("readFile", path, host.readFile(path)),
        ...(host.readDirectory && { readDirectory: path => noted("readDirectory", path, host.readDirectory!(path)) }),
        ...(host.listFiles && { listFiles: path => noted("listFiles", path, host.listFiles!(path)) }),
    }
}

/** Would `host` answer each of `reads` as it did? */
export function stillReads(host: ProjectHost, reads: Readonly<Record<string, string>>): boolean {
    return Object.entries(reads).every(([key, hash]) => {
        const call = key.slice(0, key.indexOf(":")) as keyof ProjectHost
        return hashOf(JSON.stringify(host[call]?.(key.slice(call.length + 1))) ?? "") === hash
    })
}

/** The files `notingHost` noted as read. */
export function filesRead(reads: Readonly<Record<string, string>>): string[] {
    return Object.keys(reads).filter(key => key.startsWith("readFile:")).map(key => key.slice("readFile:".length))
}
