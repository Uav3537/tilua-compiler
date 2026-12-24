/**
 * A tilua project -> one Luau file.
 *
 * Roblox's `require` takes an Instance, so a bundle cannot use it between its
 * own modules. Instead every module becomes an entry in one table, loaded by a
 * `require` of the bundle's own:
 *
 *   local G
 *   G = {
 *       modules = {
 *           ["src/util"] = {
 *               names = { clamp = true },
 *               load = function(exports)
 *                   function exports.clamp(x) ... end
 *               end,
 *           },
 *           ["src/main"] = {
 *               load = function(exports)
 *                   local util
 *                   util = G.require("src/util")
 *                   print(util.clamp(2))
 *               end,
 *           },
 *       },
 *       records = {},
 *       require = function(name) ... end,
 *   }
 *   G.require("src/main")
 *
 * Modules behave as ES modules do:
 *
 *   - A module's record exists, marked `loading`, before its code runs. In a
 *     cycle — `a` imports `b`, which imports `a` back — `b` gets `a`'s exports
 *     table as it stands instead of loading `a` again, and `a`'s hoisted
 *     functions are already on it.
 *   - Reading an export the module has not initialized yet (`names`) is an
 *     error, like reading a `let` before its declaration.
 *   - Imports are read through the exporting module's table, so they are live;
 *     so are re-exports (`links`) and `export *` (`stars`), which the table
 *     looks up in the other module on every read.
 *   - `import("./x")` is `G.import("src/x")`, a wrapper around that same
 *     `require`: the module's exports table, asked for where the code runs.
 *
 * A project -> several Luau files (`output`).
 *
 * The table does not have to be filled by one file. The entry's file holds the
 * runtime and some of the modules; every other file is a function that adds
 * its modules to the table it is handed:
 *
 *   return function(G)
 *       G.modules["src/shop"] = { load = function(exports) ... end }
 *   end
 *
 * `G.files` says which file each of those modules is in, and `require` loads
 * that file — once — the first time one of its modules is asked for, from
 * beside the entry's file: with `loadfile`, which every Lua but Luau has, or
 * with `require` by path where a library says its Lua reads one
 * (`requireByPath`, as `@tilua-types/luau` does). `"chunks"` keeps everything
 * the entry imports in the entry's file and splits off what only an
 * `import()` reaches.
 *
 * A project -> a file per module, and no entry (`"output": "files"`).
 *
 * Every `.tilua` under `rootDir` becomes a file under `outDir`, in the same
 * place, and any of them is a file a script can `require`. The runtime is a
 * file of its own, `_tilua.luau`, which each of them requires first; each
 * then adds its module to the table and returns the module's exports:
 *
 *   local G = require("./_tilua")
 *   G.modules["src/main"] = { load = function(exports)
 *       local shape
 *       shape = G.require("src/shape", function() return require("./shape") end)
 *       ...
 *   end }
 *   return G.run("src/main")
 *
 * An import is still `G.require`, so the modules still behave as ES modules
 * do — a cycle gets the exports as they stand, which Luau's own `require`
 * would refuse — and the function after the name loads the module's file,
 * with its path written out, only if nothing has yet. `run` is `require`
 * under `xpcall` for the first file asked for, so an error is reported in the
 * project's files once, however deep the files that raised it.
 *
 * A Luau module of the project is imported the same way, and is not compiled:
 * the function hands what its own file returns to `G.luau`, which makes the
 * module's exports of it.
 *
 * From an entry, which can be a Luau module itself, it goes in the bundle like
 * any other module, its `load` being its own code (embed.ts):
 *
 *   ["src/lib.luau"] = { luau = true, load = function() ... return lib end }
 *
 * `G.value` runs it once and answers what it returns, which is what a `require`
 * gives; an `import` gets the exports that `G.luau` makes of that. A `require`
 * of a tilua module gives its exports table, as it does with `"files"`.
 */
import { readFileSync, statSync } from "node:fs"
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path"
import {
    parse, analyzeScopes, analyzeTypes, analyzeModule, resolveTypeLibraries,
    libraryGlobals, libraryModuleIndex, libraryImportHints, libraryExportedValues,
    libraryDeclarations, nodeHost,
    moduleValue, applyDirectives, UNUSED_EXPECT_ERROR, UNUSED_EXPECT_WARNING, luauString, classesOf, exportsFingerprint,
    type CallExpression, type Type, type ModuleExports, type TypedModule, type Program, type ScopeAnalysis, type TiluaConfig, type TypeAnalysis, type Directives,
    type BuildType, type LuaSyntax, type OutputMode, type ProjectHost, type TypeLibraries,
} from "@tilua/parser"
import { parse as parseLuau, parseExpressionFromSource, type CallExpression as LuauCall, type Expression as LuauExpression, type PrintOptions, type Program as LuauProgram, type Statement as LuauStatement, type TableExpression, type TableField } from "luau-parser"
import type { ConfigInput } from "./config.js"
import { configDiagnostic, luauProblems, moduleResolver, packageHost, projectOf, stampOf, tiluaFiles, walkProject, type DependencyGraph, type ImportSite, type ModuleResolver } from "./dependencies.js"
import {
    BuildCache, filesRead, hashOf, librariesStamp, notingHost, packCode, packLines, stillReads, unpackCode, unpackLines,
    type Kept, type KeptBundled, type KeptFile, type KeptLowering, type KeptOutput, type KeptProblem, type World,
} from "./cache.js"
import { helperReads, lower, replay, reservedNames, syntaxOf, SharedRuntime, type HelperReads, type LowerEffects, type LowerOptions, type ModuleInfo } from "./lower.js"
import { shapeOf } from "./shape.js"
import { treeShake } from "./treeshake.js"
import { buildLineMap, lineMapSource, VLQ_DIGITS, type Origin, type SourceOrigin } from "./linemap.js"
import { printOptions, printOutput } from "./output.js"
import { loadLowerings, type FilesAnswer, type LoadedLowering } from "./lowering.js"
import * as luau from "./luau.js"
import { Team, type Part, type PartFile, type PartResult, type Task } from "./parallel.js"
import { Names, namesIn } from "./names.js"
import { Links, luauModuleName, walkLinked } from "./links.js"
import { embedLuau } from "./embed.js"
import { isLuauFile, LuauWorkspace } from "@tilua/luau-interop"

export interface BundleOptions {
    /** The file the bundle runs, a `.tilua` or a `.luau`. Needed unless the output is `"files"`,
     *  which has no entry: every file under the config's `rootDir` is one. */
    readonly entry?: string
    /** A `tilua.config.json` path or contents. Default: the nearest config above the entry. */
    readonly config?: ConfigInput
    /** The project folder. Modules are named by their path from it, and an
     *  inline config's relative paths resolve from it. Default: the config
     *  file's folder, or else the entry's. */
    readonly root?: string
    /** Check types against the config's `types` too. Default: true. */
    readonly typeCheck?: boolean
    /** What the build is for, as every type library's lowering is told.
     *  Overrides the config's `type`; `"production"` without either. */
    readonly type?: BuildType
    /** How many files to make. Overrides the config's `output`; `"single"`
     *  without either. With `"files"`, every file under the config's
     *  `rootDir` is compiled to a file of its own, its path from `rootDir`. */
    readonly output?: OutputMode
    /** Leave out what the entry never reaches. Overrides the config's
     *  `treeShaking`; off without either. */
    readonly treeShaking?: boolean
    /** Write the map from the bundle's lines back to the project's. Overrides
     *  the config's `lineMap`; on without either. Without it an error names
     *  the bundle's lines, and the entry does not run under `xpcall`. */
    readonly lineMap?: boolean
    /** Indent the output: `"\t"` or a number of spaces. Overrides the
     *  config's `indent`; no indentation without either. */
    readonly indent?: "\t" | number
    /** Write the output on one line, with as few `;` as it can take — and so
     *  without the line map, which one line cannot have. Overrides the
     *  config's `minify`; off without either. */
    readonly minify?: boolean
    /** With `"files"`, the folder the output is written to — where a host's
     *  layout (a Rojo project) finds it. Overrides the config's `outDir`;
     *  `rootDir` without either. */
    readonly outDir?: string
    /** What the entry's file is called: `main.luau`. The other files of
     *  `"chunks"` are named after it (`main_shop.luau`), and every file takes
     *  its extension. Default: the entry's own name, with `.luau` —
     *  or `.bundle.luau`, for an entry that is a `.luau` itself. */
    readonly outFile?: string
    /** `false` when only the problems are wanted: with `"files"` the output is
     *  then made without its line maps, which take printing and reading back
     *  every file, and is not to be written. Default: true. */
    readonly emit?: boolean
    /** Keep what the build finds in the config's `cacheDir`, or else under the
     *  project's `node_modules/.cache`, and do again only what changed since
     *  the last one. For a project with a config, a file or not, and either
     *  folder; any other is made whole, as minified `"files"` are.
     *  Default: false. */
    readonly cache?: boolean
    /** Share the work out between threads, where there is enough of it: for a
     *  build of every file, as `cache` is, of a project with a config.
     *  What comes of it is the same, but that a type with a name may be
     *  written by it, as with `cache`. Default: as `cache`. */
    readonly parallel?: boolean
}

/** How the last line of every file `"files"` writes starts: what says a
 *  file is tilua's to replace or remove, and not one written by hand. On the
 *  last line, so no line the line map counts moves. */
export const WRITTEN_BY_TILUA = "-- Written by tilua"

/** One file of the output. */
export interface BundleFile {
    /** Where it goes, from the folder the output is written to: `main.luau`,
     *  `src/shop/buy.luau`. Files find each other by these, so they have to be
     *  written as they are named. */
    readonly path: string
    readonly code: string
    /** The modules in it, by name. */
    readonly modules: string[]
    /** Where each of its lines was written, by line (1-based): the source
     *  file, from the project's folder, and the line there. What the file's
     *  own line map says, for what reads a position from outside the file —
     *  a log of the place it runs in — to name the project's lines too.
     *  Absent without the line map. */
    readonly lines?: ReadonlyMap<number, Origin>
}

export interface BundleDiagnostic {
    /** Absolute path of the file it is about. */
    readonly file: string
    readonly message: string
    readonly line: number
    readonly column: number
    /** `type` and `config` problems are reported without stopping the build;
     *  `syntax`, `scope` (such as assigning to an import) and `module`
     *  problems leave no bundle. */
    readonly category: "syntax" | "scope" | "module" | "type" | "config"
    /** A test that always comes out the same, and the like: said, and no
     *  reason for the build to fail. */
    readonly severity?: "warning"
}

export interface BundleResult {
    /** The bundle — the entry's file, when there are several, and the first
     *  module's with `"files"` — or `undefined` when a module could not be
     *  compiled. Type errors are reported but do not stop it. */
    readonly code?: string
    /** Every file of the output, the entry's first. Empty when there is no
     *  bundle. */
    readonly files: BundleFile[]
    /** The bundled modules' names, entry first. */
    readonly modules: string[]
    readonly diagnostics: BundleDiagnostic[]
    /** What each module imports from which, imports only of types among them
     *  (`Dependency.typeOnly`): what `analyzeDependencies` answers with
     *  `includeTypeImports`. Tree shaking is not applied to it. There whether
     *  or not there is a bundle; empty when the build stopped before reading
     *  the project. */
    readonly dependencies: DependencyGraph
    /** Every file the build read that can change it, as absolute paths: the
     *  project's modules, the config, and the type libraries' files with what
     *  they read through the project's host. What a library's own JavaScript
     *  imports or reads by itself is not known. A build that failed lists
     *  what it had read by then. */
    readonly inputs: readonly string[]
    /** What the bundle was built for. Absent when there is none — and from a
     *  compiler from before `type`, which is how a caller can tell. */
    readonly type?: BuildType
}

interface SourceModule {
    readonly file: string
    readonly name: string
    /** The file's own text. `console:log` shows a function as the code it was
     *  written as, which only the text has. */
    readonly text: string
    /** Parsed when first asked for: a build that keeps what an earlier one
     *  made of the file may never ask. */
    readonly program: () => Program
    readonly scopes: () => ScopeAnalysis
    /** Each module it names, in order. */
    readonly specifiers: readonly string[]
}

/** What a build read, filled in as it goes: known however the build ends. */
interface BuildReads {
    dependencies: DependencyGraph
    readonly inputs: Set<string>
}

export async function bundle(options: BundleOptions): Promise<BundleResult> {
    const read: BuildReads = { dependencies: { entries: [], modules: new Map() }, inputs: new Set() }
    const result = await build(options, read)
    return { ...result, dependencies: read.dependencies, inputs: [...read.inputs] }
}

export interface CheckOptions extends Pick<BundleOptions, "config" | "root" | "type" | "output" | "typeCheck" | "cache" | "parallel"> {
    /** The folder to check. Default: the config's `rootDir`. */
    readonly folder?: string
}

export interface CheckResult extends Pick<BundleResult, "diagnostics" | "dependencies" | "inputs"> {
    /** The files checked: every `.tilua` under the folder, and what they
     *  import. Absolute paths; empty when the project could not be read. */
    readonly files: string[]
}

/** Every problem in a folder's files, with no entry to start from and nothing
 *  written: what `tsc --noEmit` is to a TypeScript project. Whatever the
 *  config's `output`, a file nothing imports is checked like any other. */
export async function check(options: CheckOptions = {}): Promise<CheckResult> {
    const read: BuildReads = { dependencies: { entries: [], modules: new Map() }, inputs: new Set() }
    const { folder, ...rest } = options
    const result = await build(rest, read, { folder })
    return {
        diagnostics: result.diagnostics,
        files: [...read.dependencies.modules.keys()].filter(file => !file.endsWith(".d.tilua")),
        dependencies: read.dependencies,
        inputs: [...read.inputs],
    }
}

/** All of Luau's syntax, as `@tilua-types/luau` says it. */
const LUAU_SYNTAX: LuaSyntax[] = [
    "compoundAssignment", "continue", "ifExpression", "floorDivision", "iteration", "attributes", "numberLiterals", "requireByPath",
]

type BuildOutcome = Omit<BundleResult, "dependencies" | "inputs">

/** One thread's part of a build (parallel.ts). */
export async function buildPart({ options, folder, checking, part }: Extract<Task, { kind: "part" }>): Promise<PartResult> {
    const read: BuildReads = { dependencies: { entries: [], modules: new Map() }, inputs: new Set() }
    let result: Omit<PartResult, "inputs"> | undefined
    const outcome = await buildWith(options, read, checking ? { folder } : undefined, undefined, { ...part, done: found => { result = found } })
    // What stopped it is told by the build itself, which then makes the whole.
    if (!result) throw new Error(outcome.diagnostics.at(-1)?.message ?? "Nothing was built")
    return { ...result, inputs: [...read.inputs] }
}

/** Parse the type libraries of a project whose files import `specifiers`, for
 *  a build of it that comes next. */
export function readLibraries(options: BundleOptions, folder: string | undefined, specifiers: readonly string[]): void {
    const { config } = projectOf(options, folder)
    if (!config) return
    const libraries = resolveTypeLibraries(config, nodeHost, new Set(specifiers.filter(specifier => !specifier.startsWith("."))))
    libraryDeclarations(config, libraries, libraries.files.map(parsedLibrary))
}

/** A part to do, and where what comes of it goes. */
interface PartToDo extends Part {
    done(result: Omit<PartResult, "inputs">): void
}

/** With `checking`, everything up to printing the output, for a folder's files. */
async function build(options: BundleOptions, read: BuildReads, checking?: { readonly folder?: string }): Promise<BuildOutcome> {
    const team: { now?: Team } = {}
    try {
        return await buildWith(options, read, checking, team)
    } finally {
        team.now?.close()
    }
}

async function buildWith(
    options: BundleOptions,
    read: BuildReads,
    checking: { readonly folder?: string } | undefined,
    /** Where the threads it starts are left, to be closed when it is over. */
    team: { now?: Team } | undefined,
    part?: PartToDo,
): Promise<BuildOutcome> {
    const { config, problems, root, entry, from } = projectOf(options, checking?.folder)
    const diagnostics: BundleDiagnostic[] = problems.map(configDiagnostic)
    // An inline config is no file, though it is placed as if it were one.
    if (typeof options.config !== "object") {
        for (const file of [config?.path, ...problems.map(p => p.file)]) {
            if (file !== undefined && nodeHost.readFile(file) !== undefined) read.inputs.add(resolve(file))
        }
    }

    const mode: OutputMode = options.output ?? config?.output ?? "single"
    const type: BuildType = options.type ?? config?.type ?? "production"
    // A file per module, and no entry: every file under `rootDir` is one.
    const perFile = mode === "files"
    const rootDir = resolve(config?.rootDir ?? root)
    /** Where a problem with the build as a whole is reported. */
    const anchor = entry ?? config?.path ?? from
    const stop = (message: string, file = anchor): BuildOutcome => ({
        files: [], modules: [], diagnostics: [...diagnostics, { file, message, line: 1, column: 1, category: "config" }],
    })
    if (!perFile && entry === undefined && !checking) return stop("No entry to build: only \"output\": \"files\" builds without one")

    // Every module the entry reaches through an import, types included — or
    // every file under `rootDir`, and what they reach.
    const sources = new Map<string, SourceModule>()
    const directives = new Map<string, Directives>()
    const everyFile = perFile || checking !== undefined
    const folder = checking?.folder !== undefined ? resolve(checking.folder) : rootDir
    const entries = part?.entries ?? (everyFile ? tiluaFiles(folder) : [entry!])
    if (everyFile && !entries.length) return stop(`No .tilua file under ${relative(process.cwd(), folder) || "."}`)
    const resolveModule = moduleResolver(config, part?.targets)
    const packages = packageHost()
    const minify = options.minify ?? config?.minify ?? false
    // What an earlier build of the same kind found. Minified, a file of
    // `"files"` is written as one piece, which nothing can be kept of.
    const cache = options.cache && config && !(perFile && !checking && minify)
        ? BuildCache.open(config.directory, config, everyFile, [checking ? "check" : "build", everyFile ? folder : entry, root, mode, type, config, {
            treeShaking: options.treeShaking, lineMap: options.lineMap, indent: options.indent, outDir: options.outDir,
            ...(!everyFile && { minify: options.minify }),
        }])
        : undefined
    const parallel = team !== undefined && everyFile && config !== undefined && !minify
        && (options.parallel ?? options.cache ?? false)
    // An inline config may hold what a thread cannot be sent, a function say,
    // which is no more a part of it than it would be of a file.
    const sent: BundleOptions = parallel && typeof options.config === "object"
        ? { ...options, config: JSON.parse(JSON.stringify(options.config)) as BundleOptions["config"] } : options
    // With nothing kept every file is to be read, so the threads start on that.
    if (parallel && !cache?.kept) team.now = Team.for(entries)
    const facts = await team?.now?.facts(entries, config?.noLib, sent, checking?.folder)
    const walking = {
        config, root, includeTypeImports: true, resolveModule, packages, trusted: part !== undefined,
        known: (file: string) => part?.facts[file] ?? facts?.get(file) ?? cache?.kept?.files[file],
    }
    const linked = everyFile ? undefined : walkLinked(entry!, { ...walking, inputs: read.inputs })
    const { files: walked, graph } = linked ?? walkProject(entries, walking)
    read.dependencies = graph
    let broken = false
    for (const { file, name, facts, program, scopes, problem, readable, declaration } of walked.values()) {
        if (readable) read.inputs.add(file)
        if (declaration) continue
        if (problem) diagnostics.push(problem)
        if (!facts) {
            broken = true
            continue
        }
        if (facts.directives) directives.set(file, facts.directives)
        for (const d of facts.scopeProblems) diagnostics.push({ file, ...d, category: "scope" })
        sources.set(file, { file, name, text: facts.text, program, scopes, specifiers: facts.sites.map(site => site.specifier) })
    }
    if (broken) return { files: [], modules: [], diagnostics }

    // A file outside `rootDir` has no place under `outDir`. A check may be of
    // such a file, and then only one the output's own files import is a problem.
    const outsideRootDir = (files: Iterable<string>): string[] => [...files].filter(file => sources.has(file) && isOutside(rootDir, file))
    if (perFile) {
        const outside = outsideRootDir(checking ? importedFrom(rootDir, graph) : sources.keys())
        if (outside.length) {
            return {
                files: [], modules: [],
                diagnostics: [...diagnostics, ...outside.map(file => ({
                    file, message: `This file is imported, but it is outside rootDir (${relative(root, rootDir) || "."}), where every file of "files" output has to be`,
                    line: 1, column: 1, category: "module" as const,
                }))],
            }
        }
    }

    const links = linked?.links ?? new Links(
        [...sources.values()].map(({ file, text, program, scopes }) => ({ file, text, program, scopes, sites: walked.get(file)!.facts!.sites })),
        config, resolveModule, read.inputs, !perFile,
    )
    // Said once, by the build itself: its threads only do a part.
    if (!part) {
        const refused: BundleDiagnostic[] = []
        for (const { file } of perFile ? sources.values() : []) {
            for (const { specifier, target, typeOnly, line, column } of graph.modules.get(file)!.dependencies) {
                if (target === undefined || !isLuauFile(target) || typeOnly || !isOutside(rootDir, target) || isOutside(rootDir, file)) continue
                refused.push({
                    file, line, column, category: "module",
                    message: `'${specifier}' is outside rootDir (${relative(root, rootDir) || "."}), where every file of "files" output has to be`,
                })
            }
        }
        for (const { file, line, column, files } of links.circles(linked && entry)) {
            refused.push({
                file, line, column, category: "module",
                message: "These modules load each other in a circle, which Luau's `require` refuses: "
                    + files.map(member => relative(root, member).replace(/\\/g, "/")).join(" -> "),
            })
        }
        if (refused.length) return { files: [], modules: [], diagnostics: [...diagnostics, ...refused] }
    }

    const luauNames = linked ? [...graph.modules.keys()].filter(isLuauFile).map(file => namesIn(links.luauAt(file)?.program ?? luau.program([]))) : []
    const names = Names.of(...[...sources.keys()].map(file => walked.get(file)!.facts!.names), ...luauNames)
    const G = names.fresh("G")

    /** Have the threads check and lower `files`, if they are worth it. */
    const shareOut = async (files: readonly string[], kept: Kept | undefined): Promise<PartResult | undefined> => {
        const threads = team!.now ??= Team.for(files)
        if (!threads) return undefined
        const all = [...walked.values()]
        if (!all.every(({ facts }) => facts)) return undefined
        return threads.run(files, {
            options: { ...sent, cache: false, parallel: false }, folder: checking?.folder, checking: checking !== undefined,
            part: {
                entries, keep: cache !== undefined, helpers: kept?.table === G ? kept.helpers : [],
                facts: Object.fromEntries(all.map(({ file, facts }) => [file, facts!])),
                targets: Object.fromEntries(all.map(({ file, facts }) =>
                    [file, Object.fromEntries(facts!.sites.map(({ specifier }) => [specifier, resolveModule(file, specifier) ?? null]))])),
            },
        }, base => names.fork().fresh(base))
    }

    // Types are needed either way: lowering reads them (`for x in list`).
    const analysis = await analyzeModules([...sources.values()], config, read.inputs, resolveModule, packages, links, cache && {
        kept: cache.kept,
        isDeclaration: file => walked.get(file)?.declaration ?? true,
        textOf: file => walked.get(file)?.facts?.text,
        sitesOf: file => walked.get(file)?.facts?.sites ?? [],
    }, parallel ? shareOut : undefined, part)

    // Everything a bundle is made of, but for what `cache` already goes by.
    const stamp = !cache || everyFile ? undefined : hashOf(JSON.stringify([
        options.typeCheck !== false, options.outFile, diagnostics,
        [...graph.modules.values()].map(({ file, dependencies }) => [file, walked.get(file)?.facts?.text ?? links.readFile(file), dependencies]),
    ]))
    const made = analysis.kept && !analysis.changed.size ? analysis.kept.bundle : undefined
    if (made && made.stamp === stamp) {
        const files = made.files.map(({ lines, ...file }): BundleFile => ({ ...file, ...(lines && { lines: unpackLines(lines) }) }))
        return { code: files[0].code, files, modules: [...made.modules], diagnostics: [...made.diagnostics], type }
    }

    // What the project's type libraries lower. The compiler lowers tilua
    // itself; a call written against a library's types is the library's to
    // explain, and this is where those explanations come from.
    const { lowerings, problems: loweringProblems } = await loadLowerings(analysis.lowerings)
    for (const p of loweringProblems) {
        diagnostics.push({ file: p.file, message: p.message, line: 1, column: 1, category: "config" })
    }
    // Whoever writes the entry in Luau runs the bundle in Luau.
    if (entry !== undefined && !perFile && /\.luau$/i.test(entry)) lowerings.unshift({ plugin: { syntax: LUAU_SYNTAX }, from: "luau" })
    if (options.typeCheck !== false) diagnostics.push(...analysis.diagnostics)

    // Lower each module the entry needs at runtime: an import only of types
    // requires nothing, and brings no module in.
    const requireExpression = luau.member(luau.identifier(G), "require")
    const importExpression = luau.member(luau.identifier(G), "import")
    /** What a `require` in `file` is written as in a bundle, of a module that
     *  goes in it: `needed` is told which. */
    const requiredIn = (file: string, needed: (target: string, name: string) => void) => (call: CallExpression | LuauCall): LuauExpression | undefined => {
        const found = links.required(file, call)
        if (found?.target === undefined || found.left) return undefined
        const { target } = found
        const own = isLuauFile(target) ? luauName(target) : sources.get(target)?.name
        if (own === undefined) return undefined
        needed(target, own)
        return luau.call(luau.member(luau.identifier(G), isLuauFile(target) ? "value" : "require"), [luau.string(own)])
    }
    // Another file of the output is loaded with `require` where the
    // libraries say their Lua reads a path, and with `loadfile` elsewhere.
    const byPath = syntaxOf(lowerings).has("requireByPath")
    // Each file is required by the others, and by whatever script wants it:
    // only a Lua that requires a file by its path can.
    if (perFile && !byPath) {
        return stop("\"output\": \"files\" needs a Lua that requires a file by its path, which Lua 5.1 does not — "
            + "add \"luau\" to 'types' (\"roblox\" loads it)", config?.path ?? anchor)
    }
    /** Where each module's file goes with `"files"`: its path from `rootDir`. */
    const outputPath = (file: string): string => relative(rootDir, file).replace(/\\/g, "/").replace(/\.tilua$/, ".luau")
    const fileOfModule = new Map([...sources.values()].map(s => [s.name, s.file]))
    const luauName = (file: string): string => luauModuleName(root, file)
    // Where the files end up, and how they reach each other there: as they
    // are written, unless a library's host puts them somewhere else.
    const outDir = resolve(options.outDir ?? config?.outDir ?? rootDir)
    const written = (file: string): string => join(outDir, outputPath(file))
    let host: FilesAnswer | undefined
    let runtimeFile = join(outDir, "_tilua.luau")
    if (perFile) {
        const outputs = [...sources.keys()].filter(file => !checking || !isOutside(rootDir, file)).map(written)
        const taken = new Set(outputs.map(pathKey))
        for (let n = 2; taken.has(pathKey(runtimeFile)); n++) runtimeFile = join(outDir, `_tilua${n}.luau`)
        // In the order the libraries load, each building on the answer of the
        // ones before it; the last answer is the host.
        for (const { plugin, options: own } of lowerings) {
            host = plugin.files?.({ options: own ?? {}, type, directory: config?.directory ?? root, rootDir, outDir, files: outputs, runtime: runtimeFile, base: host }) ?? host
        }
        for (const problem of host?.problems ?? []) {
            diagnostics.push({
                file: problem.file ?? config?.path ?? anchor, message: problem.message, line: 1, column: 1, category: "config",
                ...(problem.severity === "warning" && { severity: "warning" as const }),
            })
        }
        if (host?.runtime !== undefined) {
            if (isOutside(outDir, resolve(host.runtime))) return stop(`The runtime has to go inside outDir, not at ${host.runtime}`)
            if (taken.has(pathKey(host.runtime))) return stop(`The runtime cannot go at ${host.runtime}: a module's file is there`)
            runtimeFile = resolve(host.runtime)
        }
    }
    /** Where a file of the output is in the host, as names from the top. */
    const placeOf = (file: string): readonly string[] => host?.place?.(file) ?? placeInFolder(relative(outDir, file))
    /** What the file at `from` passes to `require` for the one at `to`. */
    const requireFrom = (from: string, to: string): string => pathBetween(placeOf(from), placeOf(to), host?.root)
    /** A file the host runs, which nothing loads with `require`. */
    const isScript = (file: string): boolean => host?.script?.(file) ?? false
    const modules = new Map<string, LoweredModule>()
    // Where every emitted node was written, across all the modules. The
    // bundle is one file, so this is the only way back to the project.
    const origins = new WeakMap<object, SourceOrigin>()
    // Each helper once for the bundle, not once in every module that uses it.
    const shared = new SharedRuntime(names)
    // What earlier builds wrote is of use while the names in it are.
    const kept = analysis.kept && analysis.kept.table === G && shared.keep(analysis.kept.helpers) ? analysis.kept : undefined
    // What the threads wrote is, too: they had the kept names from the start.
    const given = analysis.given && shared.keep(analysis.given.helpers) ? analysis.given : undefined
    const stopped = given !== undefined && Object.values(given.files).some(file => file.moduleProblems.length > 0)
    if (part) shared.keep(part.helpers)
    // A module is a function of its own, so its generated names depend on
    // nothing the other files say: an edit of one leaves the others as they were.
    const reserved = [G, ...reservedNames(lowerings)]
    const namesFor = (file: string): Names => Names.of(walked.get(file)!.facts!.names, reserved)
    // What the entry never reaches is left out, when the project asks.
    const shaking = options.treeShaking ?? config?.treeShaking ?? false
    // How the output is written, and in which Lua.
    const format = { indent: options.indent ?? config?.indent, minify }
    // Errors named in the project's files, or left as Luau raised them. A
    // minified file is one line, which a map cannot tell apart.
    const mapping = !format.minify && (options.lineMap ?? config?.lineMap ?? true)
    // With a map, an expression written over several lines is printed over
    // them too — an argument, an operand, a branch on a line of its own where
    // it had one — so an error in it names its own line, not its statement's.
    // The brackets that keep a call to one value are the compiler's own, and
    // say nothing of where it was written: what is in them does.
    const originOf = (node: LuauExpression): SourceOrigin | undefined =>
        origins.get(node) ?? (node.type === "ParenthesizedExpression" ? originOf(node.expression) : undefined)
    const printing: PrintOptions = {
        ...printOptions(syntaxOf(lowerings), format),
        ...(mapping && {
            breakBefore: (node, previous) => {
                const at = originOf(node)
                const before = originOf(previous)
                return at !== undefined && before !== undefined && at.file === before.file && at.line > before.end
            },
        }),
    }
    const resolveIn = (file: string) => (specifier: string): string | undefined => {
        const found = resolveModule(file, specifier)
        return found !== undefined && sources.has(found) ? found : undefined
    }
    // Without an entry every file is one, and nothing is left unreached.
    const shaken = shaking && entry !== undefined && !perFile
        ? treeShake([...sources.values()].map(s => ({ file: s.file, program: s.program(), scopes: s.scopes(), resolve: resolveIn(s.file) })), [entry, ...linked!.required])
        : undefined
    /** What tree shaking has to say of `file`, as text. */
    const shakenAs = (file: string): string => {
        if (!shaken) return ""
        const { removed } = shaken.modules.get(file)!
        const source = sources.get(file)!
        return JSON.stringify([
            source.program().body.statements.flatMap((statement, i) => (removed.has(statement) ? [i] : [])),
            source.specifiers.map(specifier => [runsAnything(file, specifier), isNeeded(file, specifier)]),
        ])
    }
    // What a Luau module does as it runs is not looked into.
    const runsAnything = (file: string, specifier: string): boolean => {
        if (isLuauFile(resolveModule(file, specifier) ?? "")) return true
        const target = resolveIn(file)(specifier)
        return target !== undefined && shaken!.sideEffects.has(target)
    }
    const isNeeded = (file: string, specifier: string): boolean => {
        if (isLuauFile(resolveModule(file, specifier) ?? "")) return true
        const target = resolveIn(file)(specifier)
        return target !== undefined && shaken!.required.has(target)
    }
    /** What `file` was lowered to before, or by another thread, if it would be
     *  lowered to it now. */
    const keptOf = (file: string): KeptLowering | undefined => {
        const lowered = analysis.changed.has(file) ? given?.files[file]?.lowered : kept?.files[file]?.lowered
        if (!everyFile) return lowered?.bundled?.shaken === shakenAs(file) ? lowered : undefined
        // Nothing is written when a file could not be lowered.
        if (checking || stopped || !lowered) return lowered
        const output = lowered.output
        const at = written(file)
        // The paths in it are of where the host puts the files.
        return output && output.script === isScript(at) && output.runtime === requireFrom(at, runtimeFile)
            && output.requires.every(([target, path]) => (sources.has(target) || isLuauFile(target)) && requireFrom(at, written(target)) === path)
            ? lowered : undefined
    }
    const pending = part ? [...sources.keys()].filter(file => analysis.changed.has(file)) : everyFile ? [...sources.keys()] : [entry!]
    while (pending.length) {
        const file = pending.shift()!
        if (modules.has(file)) continue
        const shown = relative(root, file).replace(/\\/g, "/")
        const imports = new Set<string>()
        const dynamicImports = new Set<string>()
        const needs: (readonly [target: string, name: string, dynamic: boolean])[] = []
        const need = (target: string, name: string, dynamic = false): void => {
            if (!everyFile) {
                pending.push(target)
                needs.push([target, name, dynamic])
            }
            ;(dynamic ? dynamicImports : imports).add(name)
        }
        if (isLuauFile(file)) {
            const read = links.luauAt(file)
            diagnostics.push(...luauProblems(file, read))
            if (!read) continue
            for (const { specifier, byPath, target, line, column } of links.requiredIn(file)) {
                if (target !== undefined || !byPath || !/^(?:\.\.?|@self)(?:\/|$)/.test(specifier)) continue
                diagnostics.push({
                    file, line, column, category: "type", severity: "warning",
                    message: `Cannot find module '${specifier}': this require is left as it is written`,
                })
            }
            const { statements, returns } = embedLuau(read.program, shown, requiredIn(file, need), origins)
            modules.set(file, {
                name: luauName(file), statements, exportsName: "", luau: true,
                info: { names: [], links: [], stars: [], exports: returns }, usesScriptArgs: false, shared: [],
                imports, dynamicImports, effects: { helpers: [], asked: [] }, reads: new Map(), requires: new Map(), needs,
            })
            continue
        }
        const source = sources.get(file)!
        const requires = new Map<string, string>()
        const before = keptOf(file)
        const lowering: LowerOptions = {
            names: namesFor(file),
            perFile,
            type,
            types: before ? undefined : analysis.typesOf(file),
            lowerings,
            noLib: config?.noLib,
            libraryImport: analysis.libraryIn(file),
            source: source.text,
            file: shown,
            shared,
            shaken: shaken && {
                ...shaken.modules.get(file)!,
                runs: specifier => runsAnything(file, specifier),
                needed: specifier => isNeeded(file, specifier),
            },
            module: {
                name: source.name,
                require: requireExpression,
                import: importExpression,
                // One file has one line map. Several have one each, and a
                // module reads the one of the file it is in.
                lines: !mapping ? undefined : mode === "single" ? `${G}.lines` : `${G}.maps[${luauString(source.name)}]`,
                place: mapping ? `${G}.place` : undefined,
                fail: mapping ? `${G}.fail` : undefined,
                arrays: `${G}.arrays`,
                // The file a module is in, required from this one by its
                // path, written out.
                loader: !perFile ? undefined : name => {
                    const target = fileOfModule.get(name)
                    if (target === undefined) return undefined
                    const path = requireFrom(written(file), written(target))
                    requires.set(target, path)
                    const loaded = `require(${luauString(path)})`
                    return parseExpressionFromSource(isLuauFile(target)
                        ? `function() ${G}.luau(${luauString(name)}, ${loaded}) end` : `function() return ${loaded} end`)
                },
                required: perFile ? undefined : requiredIn(file, need),
                resolve: (specifier, dynamic) => {
                    const found = resolveModule(file, specifier)
                    if (found && isLuauFile(found)) {
                        const name = luauName(found)
                        fileOfModule.set(name, found)
                        need(found, name, dynamic)
                        return name
                    }
                    if (!found || found.endsWith(".d.tilua") || !sources.has(found)) return undefined
                    const name = sources.get(found)!.name
                    need(found, name, dynamic)
                    return name
                },
            },
        }
        if (before) {
            if (analysis.changed.has(file)) {
                for (const problem of given!.files[file].moduleProblems) diagnostics.push({ file, ...problem, category: "module" })
            }
            replay(before.effects, lowering)
            const { bundled } = before
            for (const [target, name, dynamic] of bundled?.needs ?? []) need(target, name, dynamic)
            for (const name of before.dynamicImports) dynamicImports.add(name)
            modules.set(file, {
                name: source.name, statements: bundled ? unpackCode(bundled.code, shown, origins) : [], exportsName: bundled?.exportsName ?? "exports",
                info: before.info, usesScriptArgs: before.usesScriptArgs, needs,
                shared: before.shared, imports, dynamicImports, effects: before.effects,
                reads: new Map(before.reads.map(([name, members]) => [name, members === "all" ? members : new Set(members)])),
                requires, kept: before,
            })
            continue
        }
        const lowered = lower(source.program(), source.scopes(), lowering)
        for (const d of lowered.diagnostics) diagnostics.push({ file, ...d, category: "module" })
        for (const node of allNodes(lowered.statements)) {
            const lines = lowered.origins.get(node)
            if (lines !== undefined) origins.set(node, { file: shown, line: lines.start, end: lines.end })
        }
        modules.set(file, {
            name: source.name,
            statements: lowered.statements,
            exportsName: lowered.exportsName,
            info: lowered.module,
            usesScriptArgs: lowered.usesScriptArgs,
            shared: lowered.shared,
            imports,
            dynamicImports,
            effects: lowered.effects,
            reads: shaking ? helperReads(lowered.statements, lowered.shared) : new Map(),
            requires,
            needs,
        })
    }
    const keptLowering = (module: LoweredModule, output?: KeptOutput): KeptLowering => ({
        info: module.info, usesScriptArgs: module.usesScriptArgs, shared: module.shared,
        dynamicImports: [...module.dynamicImports], effects: module.effects,
        reads: [...module.reads].map(([name, members]) => [name, members === "all" ? members : [...members]] as const),
        output,
    })
    const finishPart = (outputs?: ReadonlyMap<string, KeptOutput>): BuildOutcome => {
        const files: Record<string, PartFile> = {}
        for (const [file, module] of modules) {
            files[file] = {
                problems: analysis.problems.get(file)!,
                moduleProblems: diagnostics.filter(d => d.category === "module" && d.file === file)
                    .map(({ message, line, column, severity }) => ({ message, line, column, severity })),
                lowered: keptLowering(module, outputs?.get(file)),
            }
        }
        part!.done({ world: analysis.world(), helpers: shared.named(), files })
        return { files: [], modules: [], diagnostics: [] }
    }
    if (part && (checking || diagnostics.some(d => d.category === "module"))) return finishPart()

    // `--@tilua-nocheck`, `--@tilua-ignore`, `--@tilua-expect-error` and
    // `--@tilua-expect-warning` apply to scope and type errors and to
    // warnings, file by file.
    for (const [file, fileDirectives] of directives) {
        const semantic = diagnostics.filter(d => d.file === file && (d.category === "scope" || d.category === "type"))
        const { kept, unusedExpectErrors, unusedExpectWarnings } =
            applyDirectives(fileDirectives, semantic, d => d.line, d => d.severity === "warning")
        const suppressed = new Set(semantic.filter(d => !kept.includes(d)))
        const remaining = diagnostics.filter(d => !suppressed.has(d))
        diagnostics.length = 0
        diagnostics.push(...remaining)
        // Without type checking there is nothing an expect-error could expect.
        if (options.typeCheck === false) continue
        for (const d of unusedExpectErrors) {
            diagnostics.push({ file, message: UNUSED_EXPECT_ERROR, line: d.line, column: d.column, category: "type" })
        }
        for (const d of unusedExpectWarnings) {
            diagnostics.push({ file, message: UNUSED_EXPECT_WARNING, line: d.line, column: d.column, category: "type", severity: "warning" })
        }
    }

    // The type checker reports a missing module too; say it once.
    const moduleProblems = new Set(diagnostics.filter(d => d.category === "module").map(d => `${d.file}:${d.line}:${d.column}:${d.message}`))
    const reported = diagnostics.filter(d => d.category !== "type" || !moduleProblems.has(`${d.file}:${d.line}:${d.column}:${d.message}`))
    diagnostics.length = 0
    diagnostics.push(...reported)

    const lowered = [...modules.values()]
    const moduleNames = lowered.map(m => m.name)
    /** What is kept of a module that goes in a bundle. */
    const keptBundled = (file: string, module: LoweredModule): KeptLowering | undefined => {
        const code = packCode(module.statements, origins)
        return code === undefined ? undefined : { ...keptLowering(module), bundled: { code, exportsName: module.exportsName, needs: module.needs, shaken: shakenAs(file) } }
    }
    /** Leave what this build found for the next. */
    const keep = (outputs?: ReadonlyMap<string, KeptOutput>, bundle?: Kept["bundle"]): void => {
        if (!cache) return
        const files: Record<string, KeptFile> = {}
        const troubled = new Set(diagnostics.filter(d => d.category === "module").map(d => d.file))
        for (const { file, facts, declaration } of walked.values()) {
            if (!facts) return
            // One that could not be lowered is to say so again.
            const module = troubled.has(file) ? undefined : modules.get(file)
            const output = outputs?.get(file)
            const made: KeptFile = {
                ...facts, declaration,
                targets: Object.fromEntries(facts.sites.map(({ specifier }) => [specifier, resolveModule(file, specifier) ?? null])),
                rests: links.restsOn(file),
                problems: analysis.problems.get(file) ?? [],
                exports: analysis.exportsKnown(file),
                lowered: module?.kept && (!outputs || module.kept.output === output) ? module.kept
                    : !module ? undefined
                    : !everyFile ? keptBundled(file, module)
                    : checking || output ? keptLowering(module, output) : undefined,
            }
            // The same object says that it is as it was written.
            const earlier = cache.kept?.files[file]
            files[file] = earlier && sameKept(earlier, made) ? earlier : made
        }
        const now: Kept = { world: analysis.world(), table: G, helpers: shared.named(), files, bundle }
        const then = cache.kept
        const same = then !== undefined && then.table === G && then.bundle?.stamp === bundle?.stamp && then.helpers.length === now.helpers.length
            && JSON.stringify(then.world) === JSON.stringify(now.world)
            && Object.keys(then.files).length === walked.size
            && Object.entries(files).every(([file, { stamp, lowered }]) =>
                !analysis.changed.has(file) && then.files[file]?.stamp === stamp && then.files[file].lowered === lowered)
        if (!same) cache.save(now)
    }
    if (!part && diagnostics.some(d => d.category === "syntax" || d.category === "scope" || d.category === "module")) {
        // The next has only what is wrong to do again.
        keep()
        return { files: [], modules: moduleNames, diagnostics }
    }
    if (checking) {
        keep()
        return { files: [], modules: moduleNames, diagnostics }
    }

    // The runtime tables too, member by member: what the modules read.
    if (shaking && !part) shared.shake(lowered.map(m => m.reads))

    // Printed as it will be written, so that what cannot be is found before
    // any of it is.
    const unwritable = (problem: string): BuildOutcome => ({
        files: [], modules: moduleNames,
        diagnostics: [...diagnostics, { file: anchor, message: problem, line: 1, column: 1, category: "config" }],
    })
    const write = (node: LuauProgram): string | { problem: string } => {
        const printed = printOutput(node, printing)
        return "problem" in printed ? printed : printed.code
    }

    if (perFile) {
        // A script the host runs is not a module: nothing can import one.
        const imported: BundleDiagnostic[] = []
        for (const file of sources.keys()) {
            for (const { specifier, target, line, column } of graph.modules.get(file)!.dependencies) {
                if (target === undefined || !(sources.has(target) || isLuauFile(target)) || !isScript(written(target))) continue
                imported.push({
                    file, line, column, category: "module",
                    message: `'${specifier}' is a script the game runs, which nothing can import: move what it shares into a module of its own`,
                })
            }
        }
        if (imported.length && !part) return { files: [], modules: moduleNames, diagnostics: [...diagnostics, ...imported] }

        const runtimePath = relative(outDir, runtimeFile).replace(/\\/g, "/")
        const files: BundleFile[] = []
        const outputs = new Map<string, KeptOutput>()
        // Most files are headed by the same.
        const preludes = new Map<string, string | undefined>()
        /** `prelude` as it is printed at the top of a file, with the end of its
         *  last line; `undefined` when it cannot be printed by itself. */
        const printedPrelude = (prelude: string | undefined): string | undefined => {
            if (prelude === undefined) return ""
            if (!preludes.has(prelude)) {
                const printed = printOutput(luau.program(parseLuau(prelude).body.statements), printing)
                preludes.set(prelude, "problem" in printed || printed.split ? undefined : printed.code === "" ? "" : `${printed.code}\n`)
            }
            return preludes.get(prelude)
        }
        const wanted = options.emit !== false
        for (const [file, module] of modules) {
            const path = outputPath(file)
            const at = written(file)
            const script = isScript(at)
            // What the host runs first, then the runtime. The helpers are the
            // runtime's, set up once there; a file takes the ones its module
            // names as upvalues.
            const prelude = host?.prelude?.(at)
            // Named as the host names it, which is what an error says.
            const named = host?.place?.(at) ? `${placeOf(at).join("/")}.luau` : path
            const from = relative(dirname(at), file).replace(/\\/g, "/")
            const footer = `${WRITTEN_BY_TILUA} from ${from}: edit that file, not this one.\n`
            const shown = relative(root, file).replace(/\\/g, "/")
            const before = module.kept?.output
            if (before && !wanted) {
                files.push({ path, code: footer, modules: [module.name] })
                outputs.set(file, before)
                continue
            }
            const head = before && printedPrelude(prelude)
            if (before && head !== undefined) {
                const lines = mapping ? linesOf(before, head, shown) : undefined
                let output = before
                if (head !== before.prelude || named !== before.named) {
                    // The map counts from the top of the file.
                    const registration = lines && write(luau.program(mapRegistration(G, { path: named, modules: [module] }, lineMapSource(lines, `${G}.lineMap`))))
                    if (registration !== undefined && typeof registration !== "string") return unwritable(registration.problem)
                    output = { ...before, prelude: head, named, registration: registration ?? "" }
                }
                outputs.set(file, output)
                files.push({ path, code: `${codeOf(output)}\n${footer}`, modules: [module.name], ...(lines && { lines }) })
                continue
            }
            const body: LuauStatement[] = [
                ...(prelude !== undefined ? parseLuau(prelude).body.statements : []),
                ...parseLuau(`local ${G} = require(${luauString(requireFrom(at, runtimeFile))})`).body.statements,
            ]
            for (let i = 0; i < module.shared.length; i += 100) {
                const some = module.shared.slice(i, i + 100)
                body.push(luau.local(some, some.map(name => luau.member(luau.member(luau.identifier(G), "shared"), name))))
            }
            if (module.usesScriptArgs) body.push(...parseLuau(`local scriptArgs = ${G}.scriptArgs`).body.statements)
            body.push(luau.assign(
                [luau.index(luau.member(luau.identifier(G), "modules"), luau.string(module.name))],
                [moduleTable(module)],
            ))
            // What the file returns: its module's exports, typed where a
            // library says how. Every file returns them — a script that
            // requires it gets a table, whether or not it has anything in it.
            const value = `${G}.${mapping ? "run" : "require"}(${luauString(module.name)})`
            // A script's is thrown away: nothing requires one to read it.
            const returned = module.info.exports && !script
                ? entryReturn(lowerings, type, module.name, value, () => analysis.exportsOf(file))
                : { statements: [], value }
            if ("problem" in returned) return stop(returned.problem.message, file)
            const ending = parseLuau(`${returned.statements.join("\n")}\nreturn ${returned.value}`).body.statements
            const chunk = luau.program(body)
            let lines: Map<number, Origin> | undefined
            /** What `body` was printed as before the map and the ending. */
            let printedBody: string | undefined
            const described = body.length
            // The map goes after everything it describes.
            if (mapping && (wanted || cache || part?.keep)) {
                const printed = printOutput(chunk, printing)
                if ("problem" in printed) return unwritable(printed.problem)
                lines = buildLineMap(chunk, parseLuau(printed.code), origins, printing)
                if (!printed.split) printedBody = printed.code
                body.push(...mapRegistration(G, { path: named, modules: [module] }, lineMapSource(lines, `${G}.lineMap`)))
            }
            const registered = body.slice(described)
            body.push(...ending)
            // Only what comes after is printed now, unless its own locals
            // could be what makes the whole have too many.
            const added = body.slice(described)
            const appends = printedBody !== undefined
                && !added.some(s => s.type === "LocalStatement" || s.type === "LocalFunctionStatement")
            const rest = write(appends ? luau.program(added) : chunk)
            if (typeof rest !== "string") return unwritable(rest.problem)
            const code = appends ? `${printedBody}\n${rest}` : rest
            if (cache || part) {
                const output = partsOf(code, {
                    prelude: printedPrelude(prelude),
                    body: printedBody ?? write(luau.program(body.slice(0, described))),
                    registration: registered.length ? write(luau.program(registered)) : "",
                    ending: write(luau.program(ending)),
                }, lines, { named, script, requires: [...module.requires], runtime: requireFrom(at, runtimeFile) })
                if (output) outputs.set(file, output)
            }
            files.push({
                path,
                code: `${code}\n${footer}`,
                modules: [module.name],
                ...(lines && { lines }),
            })
        }

        if (part) return finishPart(outputs)

        const runtimeProgram = parseLuau(runtime(G, {
            several: true,
            perFile: true,
            byPath,
            files: new Map(),
            imports: lowered.some(m => m.dynamicImports.size > 0),
            luau: [...graph.modules.values()].some(m => m.dependencies.some(d => d.target !== undefined && isLuauFile(d.target) && !d.typeOnly)),
            guards: guardsOf(lowered),
            mapping,
        }))
        // Every helper a module names, once: declared before the runtime's
        // table, set up after it — a helper may read the table as it is — and
        // handed to the modules' files on it.
        const helpers = shared.chunk(new Set(lowered.flatMap(m => m.shared)))
        const helperNames = helpers.declare.flatMap(statement => (statement.type === "LocalStatement" ? statement.names.map(n => n.name) : []))
        runtimeProgram.body.statements.unshift(...helpers.declare)
        // What the host runs first in the runtime, before anything of its own.
        const runtimePrelude = host?.runtimePrelude?.()
        if (runtimePrelude !== undefined) runtimeProgram.body.statements.unshift(...parseLuau(runtimePrelude).body.statements)
        runtimeProgram.body.statements.push(...helpers.define)
        if (helperNames.length) {
            runtimeProgram.body.statements.push(luau.assign(
                [luau.member(luau.identifier(G), "shared")],
                [luau.table(helperNames.map(name => luau.field(name, luau.identifier(name))))],
            ))
        }
        // No chunk was started with anything: `scriptArgs` is empty.
        if (lowered.some(m => m.usesScriptArgs)) {
            runtimeProgram.body.statements.push(...parseLuau(`${G}.scriptArgs = {}\n${G}.arrays[${G}.scriptArgs] = true`).body.statements)
        }
        runtimeProgram.body.statements.push(luau.returns([luau.identifier(G)]))
        const runtimeCode = write(runtimeProgram)
        if (typeof runtimeCode !== "string") return unwritable(runtimeCode.problem)
        files.push({ path: runtimePath, code: `${runtimeCode}\n${WRITTEN_BY_TILUA}: the runtime every file of the project requires.\n`, modules: [] })
        // What a library writes with the output: asked last, with every module
        // lowered, so it knows what the program called.
        try {
            const more = await host?.output?.()
            for (const { file, code } of more?.files ?? []) {
                if (isOutside(outDir, resolve(file))) return stop(`A library's file has to go inside outDir, not at ${file}`)
                files.push({ path: relative(outDir, file).replace(/\\/g, "/"), code: `${code}\n${WRITTEN_BY_TILUA}: a library's own file.\n`, modules: [] })
            }
            for (const problem of more?.problems ?? []) {
                diagnostics.push({
                    file: problem.file ?? config?.path ?? anchor, message: problem.message, line: 1, column: 1, category: "config",
                    ...(problem.severity === "warning" && { severity: "warning" as const }),
                })
            }
        } catch (error) {
            return stop(`A library could not write its files: ${(error as Error).message}`)
        }
        keep(outputs)
        return { code: files[0].code, files, modules: moduleNames, diagnostics, type }
    }

    const several = mode !== "single"
    const layout = layoutOf(mode, modules.get(entry!)!, lowered, options.outFile)
    const usesScriptArgs = lowered.some(m => m.usesScriptArgs)
    /** What `load` is handed for each module that is not in the entry's file. */
    const elsewhere = new Map<string, string>()
    for (const file of layout.slice(1)) {
        for (const module of file.modules) elsewhere.set(module.name, loadPath(layout[0].path, file.path, byPath))
    }

    const program = parseLuau(runtime(G, {
        several,
        byPath,
        files: elsewhere,
        imports: lowered.some(m => m.dynamicImports.size > 0),
        luau: lowered.some(m => m.luau),
        luauFiles: lowered.filter(m => m.luau).map(m => m.name),
        guards: guardsOf(lowered),
        mapping,
    }))
    const assignment = program.body.statements[1]
    // `scriptArgs` is what the bundle was started with — the chunk's own
    // `...` — and every module reaches it, so it comes before them all.
    if (usesScriptArgs) {
        program.body.statements.unshift(luau.local(["scriptArgs"], [luau.table([{ type: "TableFieldPositional", value: { type: "VarargExpression" } as never }])]))
        program.body.statements.push(...parseLuau(`${G}.arrays[scriptArgs] = true`).body.statements)
        // A module in another file has no way to the entry's locals.
        if (several) program.body.statements.push(...parseLuau(`${G}.scriptArgs = scriptArgs`).body.statements)
    }
    const modulesTable = assignment.type === "AssignmentStatement" && assignment.values[0].type === "TableExpression"
        ? (assignment.values[0].fields.find(f => f.type === "TableFieldNamed" && f.name.name === "modules") as { value: TableExpression } | undefined)?.value
        : undefined
    if (!modulesTable) throw new Error("@tilua/compiler: the bundle runtime has no modules table")
    for (const module of layout[0].modules) {
        modulesTable.fields.push({ type: "TableFieldComputed", key: luau.string(module.name), value: moduleTable(module) })
    }
    // The helpers the file's modules name are upvalues of them all.
    const helpers = shared.chunk(new Set(layout[0].modules.flatMap(m => m.shared)))
    program.body.statements.unshift(...helpers.declare)
    // The entry runs under `xpcall`, so an error nothing caught — `nil.x`, an
    // `error` of the author's — is reported in the project's files rather than
    // as a line of this bundle, and only then raised. Without a map there is
    // nothing to report it in, and it is left to rise as it is.
    const ok = names.fresh("ok")
    const result = names.fresh("result")
    const entryModule = modules.get(entry!)!
    const entryName = luauString(entryModule.name)
    const returnsExports = entryModule.info.exports
    // A Luau entry reads what the bundle was started with as its own `...`,
    // which the function `xpcall` runs has none of.
    const passes = entryModule.luau && readsVararg(entryModule.statements)
    const started = passes && mapping ? names.fresh("started") : undefined
    const runsEntry = `${G}.${entryModule.luau ? "value" : "require"}(${entryName}${
        started !== undefined ? `, (table.unpack or unpack)(${started}, 1, ${started}.n)` : passes ? ", ..." : ""})`
    // What it returns is the libraries' to say — a type, where their Lua has
    // types — and the exports table as it is otherwise.
    const entryValue = mapping ? result : runsEntry
    const returnedBefore = analysis.kept && !analysis.changed.has(entry!) ? analysis.kept.bundle?.returned : undefined
    const returned = !returnsExports ? undefined
        : entryModule.luau ? { statements: [], value: entryValue }
        : returnedBefore?.asked === entryValue ? returnedBefore
        : entryReturn(lowerings, type, entryModule.name, entryValue, () => analysis.exportsOf(entry!))
    if (returned && "problem" in returned) return stop(returned.problem.message)
    const declarations = returned?.statements.join("\n") ?? ""
    const entryStatements = parseLuau(!mapping ? `${declarations}
${returned ? `return ${returned.value}` : runsEntry}` : `${started !== undefined ? `
local ${started} = { n = select("#", ...), ... }` : ""}
local ${ok}, ${result} = xpcall(function()
    return ${runsEntry}
end, ${G}.fail)
if not ${ok} then
    error(${result}, 0)
end
${declarations}
${returned ? `return ${returned.value}` : ""}
`).body.statements
    program.body.statements.push(...entryStatements)

    // The map is read off the printed text, so it can only be built once that
    // text exists. Its own assignment then goes in immediately before the entry
    // runs — after every module body, so nothing the map describes moves.
    let map = new Map<number, Origin>()
    if (mapping) {
        const text = write(program)
        if (typeof text !== "string") return unwritable(text.problem)
        map = buildLineMap(program, parseLuau(text), origins, printing)
    }
    if (mapping && (map.size || several)) {
        const mapStatements: LuauStatement[] = [luau.assign(
            [luau.member(luau.identifier(G), "lines")],
            [parseExpressionFromSource(lineMapSource(map, `${G}.lineMap`))],
        )]
        if (several) mapStatements.push(...mapRegistration(G, layout[0], `${G}.lines`))
        program.body.statements.splice(program.body.statements.length - entryStatements.length, 0, ...mapStatements)
    }
    // Set up once the map is there, which a helper may read as it is.
    program.body.statements.splice(program.body.statements.length - entryStatements.length, 0, ...helpers.define)

    const printed = write(program)
    if (typeof printed !== "string") return unwritable(printed.problem)
    const files: BundleFile[] = [{
        path: layout[0].path, code: printed + "\n", modules: layout[0].modules.map(m => m.name), ...(mapping && { lines: map }),
    }]
    for (const file of layout.slice(1)) {
        // Every other file: a function that adds its modules to the table it
        // is handed. It has no locals of its own for a module to trip over.
        const fileHelpers = shared.chunk(new Set(file.modules.flatMap(m => m.shared)))
        const body: LuauStatement[] = [...fileHelpers.declare]
        if (file.modules.some(m => m.usesScriptArgs)) body.push(...parseLuau(`local scriptArgs = ${G}.scriptArgs`).body.statements)
        for (const module of file.modules) {
            body.push(luau.assign(
                [luau.index(luau.member(luau.identifier(G), "modules"), luau.string(module.name))],
                [moduleTable(module)],
            ))
        }
        const chunk = luau.program([luau.returns([luau.functionExpression(luau.functionBody([G], body))])])
        // As in the entry's file: the map goes after everything it describes.
        let lines: Map<number, Origin> | undefined
        if (mapping) {
            const text = write(chunk)
            if (typeof text !== "string") return unwritable(text.problem)
            lines = buildLineMap(chunk, parseLuau(text), origins, printing)
            body.push(...mapRegistration(G, file, lineMapSource(lines, `${G}.lineMap`)))
        }
        body.push(...fileHelpers.define)
        const code = write(chunk)
        if (typeof code !== "string") return unwritable(code.problem)
        files.push({ path: file.path, code: code + "\n", modules: file.modules.map(m => m.name), ...(lines && { lines }) })
    }

    if (stamp !== undefined) {
        keep(undefined, {
            stamp, modules: moduleNames, diagnostics,
            files: files.map(({ lines, ...file }) => ({ ...file, ...(lines && { lines: packLines(lines) }) })),
            ...(returned && { returned: { asked: entryValue, statements: returned.statements, value: returned.value } }),
        })
    }
    return { code: files[0].code, files, modules: moduleNames, diagnostics, type }
}

/** What a file returns for a module that exports — the entry, or each
 *  module with `"files"`: `value`, unless a library's `entryExports` answers
 *  — the last loaded first. What it answers is Luau, and has to parse. */
function entryReturn(
    lowerings: readonly LoadedLowering[],
    type: BuildType,
    module: string,
    value: string,
    exports: () => ModuleExports,
): { statements: string[]; value: string } | { problem: { message: string } } {
    const syntax = [...syntaxOf(lowerings)]
    for (let i = lowerings.length - 1; i >= 0; i--) {
        const { plugin, from, options } = lowerings[i]
        if (!plugin.entryExports) continue
        const answer = plugin.entryExports({ options: options ?? {}, type, module, value, exports: exports(), syntax })
        if (!answer) continue
        const statements = [...(answer.statements ?? [])]
        try {
            parseLuau(`${statements.join("\n")}\nreturn ${answer.value}`)
        } catch (error) {
            return { problem: { message: `'${from}' answered entryExports with Luau that does not parse: ${(error as Error).message}` } }
        }
        return { statements, value: answer.value }
    }
    return { statements: [], value }
}

/** A module, lowered, and the modules it reaches. */
interface LoweredModule {
    readonly name: string
    readonly statements: LuauStatement[]
    readonly exportsName: string
    readonly info: ModuleInfo
    readonly usesScriptArgs: boolean
    /** A Luau module: its statements are its own, and `info.exports` says
     *  whether it returns anything. */
    readonly luau?: boolean
    /** The bundle's shared helpers it names. */
    readonly shared: readonly string[]
    /** Modules it needs before it can run: `import`, `export ... from`. */
    readonly imports: Set<string>
    /** Modules an `import()` in it names: needed when that runs, if it does. */
    readonly dynamicImports: Set<string>
    readonly effects: LowerEffects
    /** What it reads of the shared helpers. Empty without tree shaking. */
    readonly reads: HelperReads
    /** With `"files"`: the files it requires, and the paths it writes. */
    readonly requires: ReadonlyMap<string, string>
    /** From an entry: the files it brings into the bundle, in order. */
    readonly needs: KeptBundled["needs"]
    /** What an earlier build made of it, which is what there is of it: it has
     *  no `statements`. */
    readonly kept?: KeptLowering
}

/** `code` in the parts of it a later build may keep, if it is just those. */
function partsOf(
    code: string,
    parts: Record<"prelude" | "body" | "registration" | "ending", string | undefined | { problem: string }>,
    lines: ReadonlyMap<number, Origin> | undefined,
    rest: Pick<KeptOutput, "named" | "script" | "requires" | "runtime">,
): KeptOutput | undefined {
    const { prelude, body, registration, ending } = parts
    if (typeof prelude !== "string" || typeof body !== "string" || typeof registration !== "string" || typeof ending !== "string") return undefined
    if (!body.startsWith(prelude)) return undefined
    const above = lineCount(prelude)
    const output: KeptOutput = {
        prelude, body: body.slice(prelude.length), registration, ending, ...rest,
        lines: [...lines ?? []].flatMap(([line, origin]) => [line - above, origin.line]),
    }
    return codeOf(output) === code ? output : undefined
}

function codeOf({ prelude, body, registration, ending }: KeptOutput): string {
    return `${prelude}${body}\n${registration}${registration && "\n"}${ending}`
}

/** The line map of `output` under `prelude`: `file` is its source, as the
 *  project refers to it. */
function linesOf(output: KeptOutput, prelude: string, file: string): Map<number, Origin> {
    const above = lineCount(prelude)
    const lines = new Map<number, Origin>()
    for (let i = 0; i < output.lines.length; i += 2) lines.set(output.lines[i] + above, { file, line: output.lines[i + 1] })
    return lines
}

const lineCount = (text: string): number => text.split("\n").length - 1

/** A file of the output, before it is written out as Luau. */
interface OutputFile {
    readonly path: string
    readonly modules: LoweredModule[]
}

/** A module as the bundle's table holds it: what `require` needs to know
 *  about its exports, and `load`, which runs it. */
/** Do these statements read the `...` of the function they are in? A nested
 *  function's `...` is its own. */
function readsVararg(node: unknown): boolean {
    if (!node || typeof node !== "object") return false
    if (Array.isArray(node)) return node.some(readsVararg)
    const record = node as Record<string, unknown>
    if (record.type === "VarargExpression") return true
    if (record.type === "FunctionBody") return false
    for (const key in record) if (key !== "line" && key !== "column" && readsVararg(record[key])) return true
    return false
}

function moduleTable(module: LoweredModule): TableExpression {
    const { names: exported, links, stars } = module.info
    const fields: TableField[] = []
    if (module.luau) fields.push(luau.field("luau", luau.boolean(true)))
    if (exported.length) fields.push(luau.field("names", luau.table(exported.map(n => luau.field(n, luau.boolean(true))))))
    if (links.length) {
        fields.push(luau.field("links", luau.table(links.map(link => luau.field(link.name, luau.table([
            { type: "TableFieldPositional", value: luau.string(link.module) },
            ...(link.imported === undefined ? [] : [{ type: "TableFieldPositional" as const, value: luau.string(link.imported) }]),
        ]))))))
    }
    if (stars.length) fields.push(luau.field("stars", luau.table(stars.map(star => ({ type: "TableFieldPositional", value: luau.string(star) })))))
    // Vararg where the module reads a top-level `...`, so it is still valid Luau.
    fields.push(luau.field("load", luau.functionExpression(luau.functionBody(module.luau ? [] : [module.exportsName], module.statements, readsVararg(module.statements)))))
    return luau.table(fields)
}

/**
 * Which file each module goes in. The entry's file is first.
 *
 * `"chunks"`: a module the entry reaches through `import` statements alone is
 * needed before anything runs, and stays in the entry's file. Every other
 * module is there because some `import()` leads to it, and goes with the
 * `import()`s that do: the modules one alone reaches are its file, and the
 * ones several share are a file of their own, so nothing is written twice and
 * nothing is loaded before one of them is asked for.
 */
function layoutOf(mode: OutputMode, entry: LoweredModule, modules: readonly LoweredModule[], outFile: string | undefined): OutputFile[] {
    const extension = (outFile !== undefined && extname(outFile)) || ".luau"
    const entryStem = outFile !== undefined ? basename(outFile, extname(outFile))
        // Not the entry's own name: the bundle would be written over it.
        : posix.basename(entry.name).replace(/\.luau?$/i, ".bundle")
    const others = modules.filter(m => m !== entry)

    if (mode === "single") return [{ path: `${entryStem}${extension}`, modules: [entry, ...others] }]

    const byName = new Map(modules.map(m => [m.name, m]))
    const reach = (root: string): Set<string> => {
        const seen = new Set<string>()
        const stack = [root]
        while (stack.length) {
            const name = stack.pop()!
            if (seen.has(name)) continue
            seen.add(name)
            stack.push(...(byName.get(name)?.imports ?? []))
        }
        return seen
    }
    const inEntry = reach(entry.name)
    const roots = [...new Set(modules.flatMap(m => [...m.dynamicImports]))].filter(root => !inEntry.has(root))
    const reached = new Map(roots.map(root => [root, reach(root)]))
    const groups = new Map<string, { roots: string[]; modules: LoweredModule[] }>()
    for (const module of others) {
        if (inEntry.has(module.name)) continue
        const by = roots.filter(root => reached.get(root)!.has(module.name))
        const key = by.join("\n")
        if (!groups.has(key)) groups.set(key, { roots: by, modules: [] })
        groups.get(key)!.modules.push(module)
    }

    const files: OutputFile[] = [{ path: `${entryStem}${extension}`, modules: modules.filter(m => inEntry.has(m.name)) }]
    const taken = new Set([entryStem])
    for (const group of groups.values()) {
        // Named for the `import()` that reaches it, when there is only one.
        const label = group.roots.length === 1 ? group.roots[0].replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "chunk" : "shared"
        let stem = `${entryStem}_${label}`
        for (let n = 2; taken.has(stem); n++) stem = `${entryStem}_${label}_${n}`
        taken.add(stem)
        files.push({ path: `${stem}${extension}`, modules: group.modules })
    }
    return files
}

/** What the entry's `load` is handed to load `file`: where it is from the
 *  entry's own file, as the loader names a file. */
function loadPath(entryPath: string, file: string, byPath: boolean): string {
    // `loadfile` reads the file itself, so it is named in full.
    return byPath ? requirePath(entryPath, file) : posix.relative(posix.dirname(entryPath), file)
}

/** Where a file is, from the folder the output is written to: its path
 *  without the extension — and for `init.luau`, which is the folder it is in
 *  (as Luau and Rojo both read it), the folder. */
function placeInFolder(path: string): string[] {
    const parts = path.replace(/\\/g, "/").replace(/\.luau?$/, "").split("/").filter(part => part !== "")
    if (parts.at(-1) === "init") parts.pop()
    return parts
}

/** What a file at `from` passes to `require` to reach the one at `to`, both
 *  as names from the top of the tree. Luau reads `./x` from the requiring
 *  file's parent, `../x` from the one above that, and `@self/x` from the file
 *  itself, which only a folder-module (`init.luau`) has anything under. A file
 *  under another top-level container is reached from the top, by `root`. */
function pathBetween(from: readonly string[], to: readonly string[], root: string | undefined): string {
    if (root !== undefined && from[0] !== to[0]) return `${root}/${to.join("/")}`
    if (to.length > from.length && from.every((part, i) => to[i] === part)) return `@self/${to.slice(from.length).join("/")}`
    const base = from.slice(0, -1)
    // Down from the deepest folder they share, which `to` is not itself: a
    // file is named from the folder it is in.
    let shared = 0
    while (shared < base.length && shared < to.length - 1 && base[shared] === to[shared]) shared++
    const up = base.length - shared
    return `${up === 0 ? "./" : "../".repeat(up)}${to.slice(shared).join("/")}`
}

/** A path as the file system compares it. */
function pathKey(path: string): string {
    const full = resolve(path)
    return process.platform === "win32" ? full.toLowerCase() : full
}

/** How the file of the output at `from` requires the one at `to`: a path
 *  that says where it starts, and has no extension. */
function requirePath(from: string, to: string): string {
    const path = posix.relative(posix.dirname(from), to)
    const bare = path.slice(0, path.length - posix.extname(path).length)
    return bare.startsWith("../") ? bare : `./${bare}`
}

/** What the files under `folder` reach through their imports. */
function importedFrom(folder: string, graph: DependencyGraph): Set<string> {
    const reached = new Set([...graph.modules.keys()].filter(file => !isOutside(folder, file)))
    for (const file of reached) {
        for (const { target } of graph.modules.get(file)?.dependencies ?? []) if (target !== undefined) reached.add(target)
    }
    return reached
}

/** Is `file` outside `folder`? */
function isOutside(folder: string, file: string): boolean {
    const path = relative(folder, file)
    return path === "" || path.startsWith("..") || isAbsolute(path)
}

/** Statements that hand a file's line map — `map`, as Luau — to the bundle:
 *  under the file's own name, for an error's position to be read by, and under
 *  each of its modules, for a library's runtime in one of them. */
function mapRegistration(G: string, file: OutputFile, map: string): LuauStatement[] {
    // The file's name, a folder at a time and without its extension: what an
    // error's position is matched against, since the Lua running the file may
    // call it `C:\out\src\shop.luau`, `./shop` or `ReplicatedStorage.out.src.shop`.
    const extension = posix.extname(file.path)
    const parts = file.path.slice(0, file.path.length - extension.length).split(/[/.]/).filter(part => part !== "")
    const entry = `${G}.sources[#${G}.sources + 1]`
    return parseLuau([
        `${entry} = { { ${parts.map(luauString).join(", ")} }, ${map}, ${luauString(extension.slice(1))} }`,
        ...file.modules.map(module => `${G}.maps[${luauString(module.name)}] = ${G}.sources[#${G}.sources][2]`),
    ].join("\n")).body.statements
}

interface RuntimeOptions {
    /** The output is more than one file can be: `require` loads the file a
     *  module is in, and an error's position may be in any of them. */
    readonly several: boolean
    /** A file per module, each of which requires the runtime: a module's
     *  file is loaded by the function `require` is handed with its name. */
    readonly perFile?: boolean
    /** Another file is loaded with `require` by path, not `loadfile`. */
    readonly byPath: boolean
    /** What `load` is handed for each module outside the entry's file. */
    readonly files: ReadonlyMap<string, string>
    /** Some module writes `import()`. */
    readonly imports: boolean
    /** Some module imports a Luau one, or one is in the bundle. */
    readonly luau?: boolean
    /** The Luau modules in the bundle, by their paths in the project. */
    readonly luauFiles?: readonly string[]
    /** The bundle carries a line map, and what reads it. */
    readonly mapping: boolean
    /** What some module's exports table has to look up when a name is not
     *  on it: `require` checks only for what one has. */
    readonly guards: Guards
}

interface Guards {
    /** Names read too early are an error. */
    readonly names: boolean
    /** `export { a } from`. */
    readonly links: boolean
    /** `export * from`. */
    readonly stars: boolean
}

function guardsOf(modules: readonly LoweredModule[]): Guards {
    return {
        names: modules.some(m => m.info.names.length > 0),
        links: modules.some(m => m.info.links.length > 0),
        stars: modules.some(m => m.info.stars.length > 0),
    }
}

/** The exports table `require` makes: a plain table, unless a module's
 *  exports are looked up by more than what is on them. */
function exportsTable(G: string, guards: Guards): string {
    if (!guards.names && !guards.links && !guards.stars) return `
        local exports = {}`
    return `
        local initialized = {}
        local exports = setmetatable({}, {
            __index = function(_, key)
                if initialized[key] then
                    return nil
                end${guards.names ? `
                if module.names ~= nil and module.names[key] then
                    error(("Cannot access '%s' before initialization: '%s' has not reached it yet"):format(tostring(key), name), 2)
                end` : ""}${guards.links ? `
                local link = module.links ~= nil and module.links[key]
                if link then
                    local source = ${G}.require(link[1])
                    if link[2] == nil then
                        return source
                    end
                    return source[link[2]]
                end` : ""}${guards.stars ? `
                if module.stars ~= nil and key ~= "default" then
                    for _, star in ipairs(module.stars) do
                        local value = ${G}.require(star)[key]
                        if value ~= nil then
                            return value
                        end
                    end
                end` : ""}
                return nil
            end,
            __newindex = function(target, key, value)
                initialized[key] = true
                rawset(target, key, value)
            end,
        })`
}

/** How the entry's file loads another of the output's files: `loadfile`,
 *  which every Lua has, or `require` by path where the libraries say their
 *  Lua reads one. Both read it from beside the entry's file, and both get
 *  back the function the file is. */
function loader(G: string, byPath: boolean): string {
    if (!byPath) {
        return `
        -- From beside this file, wherever that is: its own path says where.
        local folder = ""
        if debug ~= nil and debug.getinfo ~= nil then
            local at = debug.getinfo(${G}.load, "S").source
            if at:sub(1, 1) == "@" then
                folder = at:match("^@(.*[/\\\\])") or ""
            end
        end
        local chunk, problem = loadfile(folder .. file)
        if chunk == nil then
            error(problem, 0)
        end
        chunk()(${G})`
    }
    // \`require\` reads a path from the file that calls it: this one.
    return `
        require(file)(${G})`
}

/** The module table and its `require`, around the modules. */
function runtime(G: string, options: RuntimeOptions): string {
    const { several, mapping } = options
    const perFile = options.perFile ?? false
    const embedded = options.luauFiles ?? []
    const files =[...options.files].map(([name, file]) => `[${luauString(name)}] = ${luauString(file)}`).join(", ")
    return `
local ${G}
${G} = {
    modules = {},
    -- Every array the program made, so \`typeof\` can tell one from an object.
    -- The keys are held weakly: being written down keeps no array alive.
    arrays = setmetatable({}, { __mode = "k" }),${mapping ? `
    -- Filled in just before the entry runs: bundle line -> { file, line }.
    lines = nil,
    -- What an error nothing caught says, in the project's files: the bundle's
    -- own positions in the message are replaced by the places they came from,
    -- and a traceback of those places follows. A message that is not a string
    -- is left as it is, and a position that is not this bundle's (a library
    -- that raised its error with one already mapped) is left alone.
    --
    -- It is an \`xpcall\` handler, and a handler that fails loses the error
    -- altogether: Luau reports only "error in error handling". So the work is
    -- done under \`pcall\`, leaning on nothing it has not checked is there (an
    -- executor may lack \`debug.info\`, or refuse it), and an error it cannot
    -- map is still answered as Luau raised it, with why.
    fail = function(message)
        -- Taken first, before anything that can fail. Level 3 is the frame
        -- that raised: past \`pcall\` and this handler.
        local trace
        if debug ~= nil and debug.traceback ~= nil then
            local ok, text = pcall(debug.traceback, "", 3)
            if ok and type(text) == "string" then
                trace = text
            end
        end
        local ok, described = pcall(${G}.describe, message, trace)
        if ok then
            return described
        end
        if type(message) ~= "string" then
            return message
        end
        local why = type(described) == "string" and described or "unknown"
        return message .. "\\n(tilua could not map this error to the project's files: " .. why .. ")" .. (trace or "")
    end,
    -- This file's name, as a position in a message spells it: where a
    -- function of it is, asked of the debug library by the function rather
    -- than by a level, which \`pcall\` would shift.
    chunk = function()
        if debug ~= nil and debug.info ~= nil then
            local found, source = pcall(debug.info, ${G}.describe, "s")
            if found and type(source) == "string" then
                return source
            end
        end
        if debug ~= nil and debug.getinfo ~= nil then
            local found, info = pcall(debug.getinfo, ${G}.describe, "S")
            if found and type(info) == "table" and type(info.short_src) == "string" then
                return info.short_src
            end
        end
        return nil
    end,
    -- A line of the file Lua calls \`source\`, as the place in the project
    -- that wrote it: \`src/a.tilua:3\`, or nil. The second answer says whether
    -- the file is the bundle's at all.
    place = function(source, line)
        local function at(map)
            local origin = map ~= nil and map[tonumber(line)] or nil
            if origin == nil then
                return nil
            end
            return origin[1] .. ":" .. tostring(origin[2])
        end
        -- Already a place in the project.
        if source:sub(-6) == ".tilua" then
            return nil, false
        end
        local chunk = ${G}.chunk()
${embedded.length ? `        if ${G}.placed[source] and source ~= chunk then
            return nil, false
        end
` : ""}${several ? `        -- This file's own map reads a position in it. One in another of the
        -- bundle's files is read by that file's: the one whose name the
        -- position ends with, by the most folders where several do.
        if chunk ~= nil and source == chunk then
            return at(${G}.lines), true
        end
        local parts = {}
        for part in source:gmatch("[^/\\\\%.]+") do
            parts[#parts + 1] = part
        end
        local map, most, tied = nil, 0, false
        for _, file in ipairs(${G}.sources) do
            local names = file[1]
            local last = #parts
            if parts[last] == file[3] then
                last = last - 1
            end
            local same = 0
            while same < #names and same < last and names[#names - same] == parts[last - same] do
                same = same + 1
            end
            if same > most then
                map, most, tied = file[2], same, false
            elseif same == most then
                tied = true
            end
        end
        -- Two files it could as well be: a wrong place is worse than none.
        if map == nil or tied then
            return nil, false
        end
        return at(map), true` : `        if chunk ~= nil and source ~= chunk then
            return nil, false
        end
        return at(${G}.lines), true`}
    end,
    -- \`fail\`'s work. \`trace\` is a traceback from where the error was
    -- raised, or nil when none could be taken.
    describe = function(message, trace)
        if type(message) ~= "string" then
            return message
        end
        local lines = ${G}.lines
        if lines == nil ${several ? `and #${G}.sources == 0 ` : ""}then
            return message .. (trace or "")
        end
        local chunk = ${G}.chunk()${several ? "" : `
        -- Failing that, a message starts with the position it was raised at.
        if chunk == nil then
            chunk = message:match("^(.-):%d+:")
        end
        if chunk == nil then
            return message .. (trace or "")
        end`}
        local place = ${G}.place
        -- A name may have a space in it: at the start of the text, all of
        -- what is in front of the line is tried before its last word.
        local source, line, rest = message:match("^(.-):(%d+)(:.*)$")
        local start = source ~= nil and place(source, line) or nil
        local mapped = start ~= nil and rest or message
        if chunk ~= nil then
            mapped = mapped:gsub(chunk:gsub("%p", "%%%0") .. ":(%d+)", function(line)
                return (place(chunk, line))
            end)
        end${several ? `
        mapped = mapped:gsub("(%S+):(%d+)", function(source, line)
            return (place(source, line))
        end)` : ""}
        mapped = (start or "") .. mapped
        local frames = {}
        local first = nil
        for frame in (trace or ""):gmatch("[^\\n]+") do
            local from, number = frame:match("^%s*(.-):(%d+)")
            local at = from ~= nil and place(from, number) or nil
            if at == nil then
                for source, line in frame:gmatch("(%S+):(%d+)") do
                    at = place(source, line)
                    if at ~= nil then
                        break
                    end
                end
            end
            if at ~= nil then
                -- Luau writes \`function name\`; Lua 5.1, \`function 'name'\`.
                local name = frame:match("function ([%w_.:]+)") or frame:match("function '([^']+)'")
                frames[#frames + 1] = "    at " .. at .. (name ~= nil and (" (" .. name .. ")") or "")
                if first == nil then
                    first = at
                end
            end
        end
        -- Raised where the map has no line: in code the compiler wrote, such
        -- as the helper \`+\` calls. The error is the code that called it —
        -- the first place in the project the traceback passes.
        if first ~= nil and start == nil and source ~= nil then
            local _, ours = place(source, line)
            if ours then
                mapped = first .. mapped:match("^.-:%d+(:.*)$")
            end
        end
        if #frames == 0 then
            return mapped
        end
        return mapped .. "\\n" .. table.concat(frames, "\\n")
    end,
    -- A line map as it is written: the files it names, and base-64 VLQ
    -- numbers, three to a line — how far down the bundle, which file, how far
    -- down that file, each counted from the line before. It is read out the
    -- first time a line is looked up, which is when something went wrong.
    lineMap = function(files, data)
        local map = {}
        return setmetatable(map, { __index = function(_, key)
            setmetatable(map, nil)
            local digits = {}
            for i = 1, 64 do
                digits[("${VLQ_DIGITS}"):byte(i)] = i - 1
            end
            local at = 1
            local function read()
                local value, scale = 0, 1
                repeat
                    local digit = digits[data:byte(at)]
                    at = at + 1
                    value = value + digit % 32 * scale
                    scale = scale * 32
                until digit < 32
                if value % 2 == 1 then
                    return -math.floor(value / 2)
                end
                return math.floor(value / 2)
            end
            local line, file, source = 0, 0, 0
            while at <= #data do
                line = line + read()
                file = file + read()
                source = source + read()
                map[line] = { files[file], source }
            end
            return map[key]
        end })
    end,` : ""}
    records = {},${several && !perFile ? `
    -- The file each module outside this one is in, as \`load\` is handed it.
    files = { ${files} },
    loaded = {},` : ""}${several && mapping ? `
    -- Every file's line map: by the module, and by the file's name.
    maps = {},
    sources = {},` : ""}${embedded.length && mapping ? `
    -- The project's Luau files: a position in one is in the project already.
    placed = { ${embedded.map(name => `[${luauString(name)}] = true`).join(", ")} },` : ""}${several && !perFile ? `
    -- Another of the bundle's files: a function that adds its modules here.
    load = function(file)
        if ${G}.loaded[file] then
            return
        end
        ${G}.loaded[file] = true${loader(G, options.byPath)}
    end,` : ""}${perFile && mapping ? `
    -- What a file returns: its module's exports. The first file asked for
    -- runs under \`xpcall\`, so an error nothing caught is reported in the
    -- project's files; the files it requires in turn are inside that already.
    running = false,
    run = function(name)
        if ${G}.running then
            return ${G}.require(name)
        end
        ${G}.running = true
        local ok, result = xpcall(${G}.require, ${G}.fail, name)
        ${G}.running = false
        if not ok then
            error(result, 0)
        end
        return result
    end,` : ""}${options.imports ? `
    -- \`import("./x")\`: the module's exports, asked for where the code runs
    -- rather than before its module does. \`require\` does the rest — and
    -- loads the file the module is in, if it is not this one.
    import = function(name${perFile ? ", load" : ""})
        return ${G}.require(name${perFile ? ", load" : ""})
    end,` : ""}${options.luau ? `
    -- A Luau module as an import reads it: all that it returns is the default
    -- export, and the fields of that, read where they are used, are the rest.
    luau = function(name, value)
        local exports = { default = value }
        if type(value) == "table" then
            setmetatable(exports, { __index = value })
        end
        ${G}.records[name] = { exports = exports }
    end,` : ""}${embedded.length ? `
    -- What a Luau module of the bundle returns, which running it once says:
    -- the bundle's \`require\` for one, as a \`require\` in the project reads it.
    values = {},
    value = function(name, ...)
        local found = ${G}.values[name]
        if found ~= nil then
            return found[1]
        end${several ? `
        if ${G}.modules[name] == nil then
            ${G}.load(${G}.files[name])
        end` : ""}
        local module = ${G}.modules[name]
        local run = module.load
        if run == nil then
            error(("Cannot require '%s': it has not returned yet, or failed"):format(name), 2)
        end
        module.load = nil
        found = { (run(...)) }
        ${G}.values[name] = found
        return found[1]
    end,` : ""}
    require = function(name${perFile ? ", load" : ""})
        local record = ${G}.records[name]
        if record ~= nil then
            return record.exports
        end
        local module = ${G}.modules[name]${perFile ? `
        -- Its file has not run: requiring it adds the module, and runs it.
        if module == nil and load ~= nil then
            load()
            record = ${G}.records[name]
            if record ~= nil then
                return record.exports
            end
            module = ${G}.modules[name]
        end
        if module == nil then
            error(("Cannot find module '%s': nothing has loaded the file it is in"):format(name), 2)
        end` : several ? `
        if module == nil then
            ${G}.load(${G}.files[name])
            module = ${G}.modules[name]
        end` : ""}${embedded.length ? `
        if module.luau then
            ${G}.luau(name, ${G}.value(name))
            return ${G}.records[name].exports
        end` : ""}${exportsTable(G, options.guards)}
        record = { loading = true, exports = exports }
        ${G}.records[name] = record
        -- A module runs once, so nothing keeps its body: anything can reach
        -- this table, and the body holds what the file kept to itself.
        local run = module.load
        module.load = nil
        run(exports)
        record.loading = false
        return exports
    end,
}
`
}

/** Definitions files, parsed once per process. A project's Roblox library is
 *  twenty thousand lines that every entry point would otherwise read again,
 *  and the tree is only read from — never changed by an analysis. The file's
 *  size and modification time say when it has to be read anew. */
const libraryCache = new Map<string, { stamp: string; program: Program }>()

function parsedLibrary(file: string): Program {
    let stamp: string
    try {
        const at = statSync(file)
        stamp = `${at.size}:${at.mtimeMs}`
    } catch {
        stamp = ""
    }
    const cached = libraryCache.get(file)
    if (cached && cached.stamp === stamp) return cached.program
    const program = parse(readFileSync(file, "utf8"))
    libraryCache.set(file, { stamp, program })
    return program
}

/** What each module's analysis was, and what it depended on. A second build in
 *  the same process — the next entry point, or a watch's next run — keeps the
 *  analysis of every module whose files are still what they were. */
const moduleAnalyses = new Map<string, {
    setting: string
    libs: readonly Program[]
    program: Program
    read: Map<string, string>
    result: ModuleAnalysis
}>()

/** A module of a build: its types — exported as importers ask, and checked
 *  once — and the scopes they are of. */
interface ModuleAnalysis {
    module: TypedModule
    scopes: ScopeAnalysis
    /** One of the project's files, checked and reported; not a file outside
     *  it that only an import reached. */
    own: boolean
}

/** Every module's types, and its type errors, against the config's type libraries.
 *
 *  Each module is checked once. An import cycle needs no second pass: a module
 *  asked for a name while its own check is still running further up the cycle
 *  works it out from the declaration (see `analyzeModule`).
 *
 *  What is read for the type libraries is added to `inputs`.
 *
 *  With `earlier`, only the modules that could come out otherwise than in the
 *  build it is of are checked (`changed`); the others' problems are the ones
 *  kept. What a checked module imports from one that is not, it reads as its
 *  declarations say, as it does in an import cycle. So it does in a `part`,
 *  which is all that is checked of one, and `shareOut` is asked first to have
 *  the modules checked and lowered in parts elsewhere (`given`). */
async function analyzeModules(
    modules: SourceModule[],
    config: TiluaConfig | undefined,
    inputs: Set<string>,
    resolveModule: ModuleResolver,
    packages: ProjectHost,
    links: Links,
    earlier: {
        readonly kept?: Kept
        isDeclaration(file: string): boolean
        textOf(file: string): string | undefined
        sitesOf(file: string): readonly ImportSite[]
    } | undefined,
    shareOut?: (files: readonly string[], kept: Kept | undefined) => Promise<PartResult | undefined>,
    part?: Part,
): Promise<{
    /** A module's types, checking it if it was not. */
    typesOf: (file: string) => TypeAnalysis
    diagnostics: BundleDiagnostic[]
    /** The type problems of each module. */
    problems: Map<string, readonly KeptProblem[]>
    /** The modules nothing kept is of use for. */
    changed: ReadonlySet<string>
    /** What was kept, if the type libraries are the ones it was found with. */
    kept: Kept | undefined
    /** What other threads made of the modules that changed. */
    given: PartResult | undefined
    /** The type libraries this was found with, as far as they are to be kept. */
    world: () => World
    /** What is known of the exports of `file`, for the next build to compare
     *  with (`KeptFile.exports`). */
    exportsKnown: (file: string) => KeptFile["exports"]
    lowerings: TypeLibraries["lowerings"][number][]
    /** What a module of the project exports, as an importer sees it. */
    exportsOf: (file: string) => ModuleExports
    /** The module library an import names from a file, if it names one. */
    libraryIn: (file: string) => (specifier: string) => { library: number; values: ReadonlySet<string> } | undefined
}> {
    const out: BundleDiagnostic[] = []
    // The names the files import that are no file of the project: module
    // libraries, if any are.
    const bare = new Set<string>()
    for (const module of modules) {
        for (const specifier of module.specifiers) {
            if (resolveModule(module.file, specifier) === undefined) bare.add(specifier)
        }
    }
    const host: ProjectHost = {
        ...packages,
        readFile(path) {
            const text = packages.readFile(path)
            if (text !== undefined) inputs.add(resolve(path))
            return text
        },
    }
    const libraries: TypeLibraries = config
        ? resolveTypeLibraries(config, host, bare)
        : { files: [], lowerings: [], declarations: [], options: [], modules: [], problems: [] }
    // Read or loaded by path, not through the host.
    for (const file of [...libraries.files, ...libraries.declarations.map(d => d.file), ...libraries.lowerings.map(l => l.file)]) {
        inputs.add(resolve(file))
    }
    for (const p of libraries.problems) out.push({ file: p.file, message: p.message, line: p.line ?? 1, column: p.column ?? 1, category: "config" })

    const keeping = earlier !== undefined || part?.keep === true
    const libraryState = !keeping ? "" : JSON.stringify([
        libraries.files, libraries.lowerings, libraries.declarations, libraries.modules, libraries.options,
        librariesStamp(libraries.files, [...libraries.lowerings, ...libraries.declarations].map(module => module.file)),
    ])
    // The libraries as they were, and all they read of the project: what they
    // declare for it is what it was, and is made only if a module is checked.
    const world = earlier?.kept?.world
    const kept = world !== undefined && world.libraries === libraryState && stillReads(nodeHost, world.reads) ? earlier!.kept : undefined
    const reads: Record<string, string> = {}
    const libs: Program[] = []
    let declared: ReturnType<typeof libraryDeclarations> | undefined
    let globals: readonly string[] = []
    let libraryExports: ReturnType<typeof libraryImportHints> | undefined
    let loaded = false
    const load = (): void => {
        if (loaded) return
        loaded = true
        libs.push(...libraries.files.map(parsedLibrary))
        // What the libraries declare for this project, as the editor has it —
        // Roblox's instance tree: `game.Workspace.Baseplate`, and each file's own
        // `script`.
        declared = config ? libraryDeclarations(config, libraries, libs, keeping ? notingHost(host, reads) : host) : undefined
        libs.push(...declared?.programs ?? [])
        globals = libraryGlobals(libs)
        libraryExports = libraryImportHints(libraries, libs)
    }
    if (kept) for (const file of filesRead(kept.world.reads)) if (nodeHost.readFile(file) !== undefined) inputs.add(file)
    const noLib = config?.noLib ?? false
    const reportsUnknown = libraries.files.length > 0 || !noLib
    const scriptOf = (file: string): readonly Program[] => declared?.fileDeclarations(file) ?? []
    const libraryModules = libraryModuleIndex(libraries)
    /** The module library `specifier` names from `file`: a module of the
     *  project of that name comes first. */
    const libraryIn = (file: string) => (specifier: string): { library: number; values: ReadonlySet<string> } | undefined => {
        const library = libraryModules.get(specifier)
        if (library === undefined || resolveModule(file, specifier) !== undefined) return undefined
        load()
        return { library, values: new Set(libraryExportedValues(libs[library])) }
    }
    /** Each module library imported somewhere: of those, only their
     *  lowerings are asked. */
    const librariesImported = new Set<number>()
    for (const specifier of bare) {
        const library = libraryModules.get(specifier)
        if (library !== undefined) librariesImported.add(library)
    }
    const typechecks = config?.typechecks
    const settingFor = `${libraries.files.join("|")}#${config?.directory ?? ""}#${JSON.stringify([config?.paths ?? {}, typechecks])}`

    const byFile = new Map(modules.map(m => [m.file, m]))
    /** Every module this build has met, by file; `undefined` for one that
     *  could not be read. */
    const met = new Map<string, ModuleAnalysis | undefined>()
    /** The files each module's imports resolved to. */
    const imported = new Map<string, Set<string>>()

    // Each file asked once a build: every module that reaches it asks again.
    const stamps = new Map<string, string | undefined>()
    const stampNow = (file: string): string | undefined => {
        if (!stamps.has(file)) stamps.set(file, stampOf(file))
        return stamps.get(file)
    }

    /** `file` and every file its imports reach, each with its stamp — what an
     *  analysis of it holds only as long as. */
    const readBy = (file: string): Map<string, string | undefined> => {
        const read = new Map<string, string | undefined>()
        const visit = (at: string): void => {
            if (read.has(at)) return
            read.set(at, stampNow(at))
            for (const next of imported.get(at) ?? []) visit(next)
        }
        visit(file)
        return read
    }

    /** Modules whose check is going on. */
    const checking = new Set<string>()
    const checked = (file: string): TypeAnalysis | undefined => {
        const module = moduleOf(file)?.module
        if (!module || checking.has(file)) return undefined
        checking.add(file)
        try {
            return module.check()
        } finally {
            checking.delete(file)
        }
    }

    let workspace: LuauWorkspace | undefined
    /** What a Luau module gives to one of tilua. */
    const luauExports = (file: string): ModuleExports | undefined => {
        load()
        workspace ??= new LuauWorkspace({
            readFile: links.readFile,
            contextOf: () => ({ config, libraryFiles: libraries.files, libs, noLib }),
            // Checked first, or its types would be worked out as Luau's
            // checker asks for them, and ask it something in turn.
            exportsAt(path) {
                checked(path)
                return moduleOf(path)?.module.exports
            },
            closureOf: () => new Map(),
            linksOf: path => links.targets(path),
            // No file changes during a build.
            sweepKey: links,
        })
        return workspace.projectOf(file).exportsOf(file)
    }

    const moduleOf = (file: string): ModuleAnalysis | undefined => {
        if (met.has(file)) return met.get(file)
        load()
        const own = byFile.get(file)
        // What only this file sees — its own `script`, where the tree has it.
        const script = own ? scriptOf(file) : []
        const ownLibs = script.length ? [...libs, ...script] : libs
        let program = own?.program()
        const remembered = moduleAnalyses.get(file)
        if (own && !earlier && remembered && remembered.setting === settingFor && ownLibs.length === remembered.libs.length
            && remembered.libs.every((lib, i) => lib === ownLibs[i])
            && remembered.program === program
            && [...remembered.read].every(([read, stamp]) => stampNow(read) === stamp)) {
            met.set(file, remembered.result)
            // Its imports were reached through modules this build has not
            // made: the files they read are the same, so are what they say.
            imported.set(file, new Set([...remembered.read.keys()].filter(read => read !== file)))
            return remembered.result
        }
        if (!program) {
            try {
                program = parse(readFileSync(file, "utf8"))
            } catch {
                met.set(file, undefined)
                return undefined
            }
        }
        // Lua's standard library is always there, so every name is checked —
        // unless the project left it out and named no library: then even
        // `print` is undeclared, and saying so would be noise.
        const scopes = own
            ? analyzeScopes(program, { builtinGlobals: globals, reportUndeclared: reportsUnknown, noLib, libraryExports })
            : analyzeScopes(program, { builtinGlobals: globals, noLib })
        const module = own
            ? analyzeModule(program, scopes, { libs: ownLibs, resolveModule: resolverFor(file), resolveRequire: requirerFor(file), libraryModules, noLib, typechecks, reportUnknownTypes: reportsUnknown })
            : analyzeModule(program, scopes, { libs, noLib, typechecks, resolveModule: resolverFor(file), libraryModules, diagnostics: false })
        const result: ModuleAnalysis = { module, scopes, own: own !== undefined }
        met.set(file, result)
        return result
    }

    const resolverFor = (file: string) => (specifier: string): ModuleExports | undefined => {
        const target = resolveModule(file, specifier)
        if (!target) return undefined
        let reached = imported.get(file)
        if (!reached) imported.set(file, reached = new Set())
        reached.add(target)
        return isLuauFile(target) ? luauExports(target) : moduleOf(target)?.module.exports
    }

    /** The type of what a `require` in `file` gives, if it loads a module of
     *  the project. */
    const requirerFor = (file: string) => (call: CallExpression): Type | undefined => {
        const target = links.requiredBy(file, call)
        if (target === undefined) return undefined
        if (isLuauFile(target)) return luauExports(target)?.default
        const exports = moduleOf(target)?.module.exports
        return exports && moduleValue(exports)
    }

    // A module is checked after the ones it imports, so that it reads what
    // their checks found. Only a module further up an import cycle is read
    // before its check is done: from its declarations (see `analyzeModule`).
    const order: string[] = []
    const visiting = new Set<string>()
    const visit = (file: string): void => {
        if (visiting.has(file)) return
        visiting.add(file)
        for (const target of links.targets(file)) if (byFile.has(target) || isLuauFile(target)) visit(target)
        if (byFile.has(file)) order.push(file)
    }
    for (const module of modules) visit(module.file)

    /** Reads what modules export under a name, or under any (`"*"`), as one that
     *  imports them does: as they are `now` — which is not done over when they
     *  are checked — or as they were in the build kept. As a hash; `undefined`
     *  when there is no such export, or too much to compare. */
    const exportsReader = (now: boolean): ((file: string, name: string) => string | undefined) => {
        const read = new Map<string, { exports: ModuleExports; program: Program } | undefined>()
        const load = (at: string): { exports: ModuleExports; program: Program } | undefined => {
            const own = byFile.get(at)
            if (now) {
                const exports = moduleOf(at)?.module.exports
                return exports && { exports, program: own ? own.program() : parse(earlier!.textOf(at) ?? "") }
            }
            const text = kept!.files[at]?.text
            if (text === undefined) return undefined
            const program = own?.text === text ? own.program() : parse(text)
            const scopes = analyzeScopes(program, { builtinGlobals: globals, noLib })
            const { exports } = analyzeModule(program, scopes, {
                libs: own ? [...libs, ...scriptOf(at)] : libs, noLib, typechecks, libraryModules, diagnostics: false,
                resolveModule: specifier => {
                    const target = kept!.files[at].targets[specifier]
                    return target ? typed(target)?.exports : undefined
                },
            })
            return { exports, program }
        }
        const typed = (at: string): ReturnType<typeof load> => {
            if (!read.has(at)) read.set(at, load(at))
            return read.get(at)
        }
        return (file, name) => {
            // The Luau an earlier build read is not kept, so what was exported
            // of it cannot be told.
            if (!now && restedOnLuau(file)) return undefined
            const found = typed(file)
            const exports = found && (name === "*" ? found.exports : exportNamed(found.exports, name))
            const said = exports && fingerprint(exports, libraryClasses ??= classesOf(libs), 2_000_000)
            return said === undefined ? undefined : hashOf(`${said} ${variancesIn(found!.program)}`)
        }
    }
    /** What the exports of each module were found to be, by name. */
    const exportsNow = new Map<string, Record<string, string>>()
    /** The modules whose exports may be others than in the build kept. */
    const unsure = new Set<string>()
    let libraryClasses: ReadonlySet<string> | undefined

    /** Whether a module, or one that it imports, had types from Luau modules or
     *  a `require` in the build kept. */
    const restedOnLuau = (file: string): boolean => {
        const reached = new Set([file])
        for (const at of reached) {
            const then = kept!.files[at]
            if (then?.rests !== undefined) return true
            for (const target of Object.values(then?.targets ?? {})) if (target !== null) reached.add(target)
        }
        return false
    }

    /** The modules that could come out otherwise than in the build kept: one
     *  whose text changed, or an import of whose leads elsewhere, and one that
     *  imports a name that a file exports something else under than it did. What
     *  a module is checked against is its text and those exports, nothing more. */
    const changedSince = (kept: Kept): Set<string> => {
        const changed = new Set<string>()
        /** The importers of each file, with the names each takes from it. */
        const importers = new Map<string, Map<string, Set<string>>>()
        for (const { file } of modules) {
            for (const { specifier, names } of earlier!.sitesOf(file)) {
                const target = resolveModule(file, specifier)
                if (target === undefined) continue
                let known = importers.get(target)
                if (!known) importers.set(target, known = new Map())
                let taken = known.get(file)
                if (!taken) known.set(file, taken = new Set())
                // A definitions file says more than what it exports.
                if (!names.length || earlier!.isDeclaration(target)) taken.add("*")
                else for (const { name } of names) taken.add(name)
            }
        }
        const [before, now] = [exportsReader(false), exportsReader(true)]
        const compares = new Map<string, boolean>()
        /** Does `file` export under `name` what it did? Not known is no. */
        const isSame = (file: string, name: string): boolean => {
            const key = `${name} ${file}`
            let same = compares.get(key)
            if (same === undefined) {
                const said = kept.files[file] && now(file, name)
                if (said !== undefined) {
                    let known = exportsNow.get(file)
                    if (!known) exportsNow.set(file, known = {})
                    known[name] = said
                }
                compares.set(key, same = said !== undefined && said === (kept.files[file].exports?.[name] ?? before(file, name)))
            }
            return same
        }
        // Every file whose exports may be others, each looked at once: when one
        // is added for what it imports, that is not yet the final word on it,
        // but what is compared is — the whole project, then and now.
        const pending = unsure
        for (const { file, text, specifiers, program } of modules) {
            const then = kept.files[file]
            const sameImports = then && !then.declaration && specifiers.every(s => (then.targets[s] ?? undefined) === resolveModule(file, s))
            const sameLuau = then?.rests === links.restsOn(file)
            if (sameImports && sameLuau && then.text === text) continue
            changed.add(file)
            // Exports the same, unless what it imports does not: then it is
            // reached below.
            if (sameImports && sameLuau && shapeOf(parse(then.text)) === shapeOf(program())) continue
            pending.add(file)
        }
        // Definitions files are not checked, but are imported from.
        for (const file of importers.keys()) {
            if (earlier!.isDeclaration(file) && kept.files[file]?.text !== earlier!.textOf(file)) pending.add(file)
        }
        let compared = 0
        for (const file of pending) {
            let importedBy = [...importers.get(file) ?? []].filter(([importer]) => !(changed.has(importer) && pending.has(importer)))
            if (!importedBy.length) continue
            // Once much of the project is in, looking further costs more than it saves.
            if (compared < Math.max(MOST_COMPARED, modules.length / 4)) {
                compared++
                load()
                importedBy = importedBy.filter(([, names]) => ![...names].every(name => isSame(file, name)))
            }
            for (const [importer] of importedBy) {
                changed.add(importer)
                pending.add(importer)
            }
        }
        return changed
    }
    const changed: ReadonlySet<string> = part ? new Set(part.files) : kept ? changedSince(kept) : new Set(modules.map(m => m.file))
    const shared = await shareOut?.(order.filter(file => changed.has(file)), kept)
    // The libraries changed while the build ran: nothing fits together.
    const given = shared && shared.world.libraries === libraryState ? shared : undefined
    if (given) {
        for (const file of given.inputs) inputs.add(file)
        Object.assign(reads, given.world.reads)
    } else if (!kept) load()
    const declaredProblems: World["problems"] = kept?.world.problems ?? given?.world.problems
        ?? (declared?.problems ?? []).map(p => ({ file: p.file, message: p.message, line: p.line ?? 1, column: p.column ?? 1 }))
    for (const p of declaredProblems) out.push({ ...p, category: "config" })

    if (!given) for (const file of order) if (changed.has(file)) checked(file)
    // Reported in the project's order, whatever order they were checked in.
    const problems = new Map<string, readonly KeptProblem[]>()
    for (const { file } of modules) {
        const known = changed.has(file) ? given?.files[file] : kept?.files[file]
        if (known) {
            problems.set(file, known.problems)
            continue
        }
        if (!changed.has(file)) continue
        const { module, scopes } = moduleOf(file)!
        problems.set(file, [
            // A name nothing declares is reported, but builds: in Luau it is a
            // global that reads as nil, not a program that cannot be compiled.
            ...scopes.diagnostics.filter(d => d.kind === "undeclared")
                .map(d => ({ message: d.message, line: d.node.line.start, column: d.node.column.start })),
            ...module.check().diagnostics.map(d => {
                const at = d.node as { line: { start: number }; column: { start: number } }
                return { message: d.message, line: at.line.start, column: at.column.start, severity: d.severity }
            }),
        ])
    }
    for (const [file, found] of problems) for (const problem of found) out.push({ file, ...problem, category: "type" })

    // Kept for the next build: every module whose files could all be read.
    for (const module of modules) {
        // One kept on disk is compared with what it was, for which it has to be
        // read the way that was: from the start.
        const result = earlier || given ? undefined : met.get(module.file)
        if (!result) continue
        const read = readBy(module.file)
        // Nor one with types from Luau: `read` is not all that those rest on.
        if (![...read].every(([at, stamp]) => stamp !== undefined && !links.reachesOut(at))) continue
        const script = scriptOf(module.file)
        moduleAnalyses.set(module.file, {
            setting: settingFor,
            libs: [...libs, ...script],
            program: module.program(),
            read: read as Map<string, string>,
            result,
        })
    }

    const exportsOf = (file: string): ModuleExports => moduleOf(file)!.module.exports
    const lowerings = libraries.lowerings.filter(l => l.module === undefined || librariesImported.has(l.library))
    return {
        typesOf: file => moduleOf(file)!.module.check(),
        diagnostics: out, problems, changed, kept, given, lowerings, exportsOf, libraryIn,
        // Read when the build is over: a file's own `script` is asked of the
        // libraries as the file is checked.
        exportsKnown: file => (kept && !unsure.has(file) ? kept.files[file]?.exports : exportsNow.get(file)),
        world: () => ({ libraries: libraryState, reads: { ...kept?.world.reads, ...reads }, problems: declaredProblems }),
    }
}

/** With how much of a module's exports to write at most, which a parser from
 *  before 15.4 takes no notice of. */
const fingerprint: (exports: ModuleExports, libraryClasses: ReadonlySet<string>, limit: number) => string | undefined = exportsFingerprint

/** Is `now`, of a file, what `then` was? What takes long to compare is the same
 *  object, or it is taken for another. */
function sameKept(then: KeptFile, now: KeptFile): boolean {
    return then.stamp === now.stamp && then.text === now.text && then.sites === now.sites && then.lowered === now.lowered
        && then.problems === now.problems && then.declaration === now.declaration && then.rests === now.rests
        && JSON.stringify([then.targets, then.exports]) === JSON.stringify([now.targets, now.exports])
}

/** What `exports` has under `name`, as exports of their own. Without anything
 *  there is no saying what an importer is told: that may name the others. */
function exportNamed(exports: ModuleExports, name: string): ModuleExports | undefined {
    const value = name === "default" ? undefined : exports.values.get(name)
    // The types that come along with a value: `z.infer` with `z`.
    const types = [...exports.types.keys()].filter(type => type === name || type.startsWith(`${name}.`))
    const byDefault = name === "default" ? exports.default : undefined
    if (value === undefined && !types.length && byDefault === undefined) return undefined
    const docs = exports.docsOf?.(name)
    return {
        values: new Map(value === undefined ? [] : [[name, value]]),
        types: new Map(types.map(type => [type, exports.types.get(type)!])),
        ...(byDefault !== undefined && { default: byDefault }),
        docsOf: asked => (asked === name ? docs : undefined),
    }
}

/** How many files' exports are compared with what they were, whatever the
 *  size of the project. */
const MOST_COMPARED = 20

/** How each alias of a module says its parameters compare (`<out T>`), which
 *  shows in no type it exports. */
function variancesIn(program: Program): string {
    return JSON.stringify(program.body.statements.flatMap(statement => {
        const alias = statement.type === "ExportTypeAliasStatement" ? statement.alias : statement.type === "TypeAliasStatement" ? statement : undefined
        return alias?.generics.some(p => p.variance) ? [[alias.name.name, alias.generics.map(p => p.variance ?? null)]] : []
    }))
}

/** Every node inside `statements`, nested ones included. */
function allNodes(statements: readonly LuauStatement[]): object[] {
    const out: object[] = []
    const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) return void value.forEach(visit)
        const record = value as Record<string, unknown>
        if (typeof record.type === "string") out.push(record)
        for (const key in record) {
            if (key !== "line" && key !== "column") visit(record[key])
        }
    }
    visit(statements)
    return out
}
