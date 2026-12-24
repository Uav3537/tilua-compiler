/**
 * Which file imports what from which.
 *
 * `bundle` finds the modules of a build with this walk, and
 * `analyzeDependencies` hands the same walk out without building anything, so
 * the two cannot disagree. It needs the files parsed and their scopes, and no
 * types: whether an import is only of types is whether anything reads the
 * name as a value.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import {
    parse, parseWithRecovery, analyzeScopes, importExpressions, resolveModulePath, resolveTypeLibraries, libraryModuleIndex,
    nodeHost, directivesOf, ParseError, LexError,
    type ConfigProblem, type Directives, type Identifier, type Program, type ProjectHost, type ScopeAnalysis, type StringLiteral, type TiluaConfig,
} from "@tilua/parser"
import { resolveConfig, type ConfigInput } from "./config.js"
import type { BundleDiagnostic } from "./bundle.js"
import { namesIn } from "./names.js"
import type { Targets } from "./parallel.js"
import { isLuauFile } from "@tilua/luau-interop"
import { walkLinked } from "./links.js"

export interface DependencyOptions {
    /** The file to start from, a `.tilua` or a `.luau`; what a `require`
     *  loads is followed too. Without one, every `.tilua` file under the
     *  config's `rootDir` is an entry, and only imports are followed. */
    readonly entry?: string
    /** A `tilua.config.json` path or contents. Default: the nearest config above the entry. */
    readonly config?: ConfigInput
    /** The project folder, which modules are named from. Default: the config
     *  file's folder, or else the entry's. */
    readonly root?: string
    /** Include what is imported only as a type, marked `typeOnly`, and the
     *  modules reached only that way. Without it, only what is needed when
     *  the program runs. Default: false. */
    readonly includeTypeImports?: boolean
}

export interface DependencyGraph {
    /** The files it starts from, as absolute paths. */
    readonly entries: readonly string[]
    /** Every module reached, by its file's absolute path: the tilua ones, and
     *  from an entry the Luau ones too. */
    readonly modules: ReadonlyMap<string, ModuleDependencies>
}

export interface DependencyAnalysis extends DependencyGraph {
    /** Config problems, and files that could not be read or parsed. A file
     *  with a syntax error is still in the graph, with the imports that could
     *  be read. An import that names nothing is not here: its `status` says so. */
    readonly diagnostics: readonly BundleDiagnostic[]
}

export interface ModuleDependencies {
    /** Absolute path. */
    readonly file: string
    /** The path from the project folder, without `.tilua`, as in `BundleResult.modules`.
     *  A Luau module's has its extension. */
    readonly name: string
    /** One for each import written: the statements in order, then each
     *  `import()`, and from an entry each `require`. */
    readonly dependencies: readonly Dependency[]
}

export interface Dependency {
    /** As written: `"@shared/util"`, or for a `require` of an instance
     *  `"script.Parent.util"`. */
    readonly specifier: string
    /** `import ... from`, `export ... from`, `import()`, or `require()`. */
    readonly kind: "import" | "export" | "dynamic" | "require"
    /** `"library"` is a type library that is a module (`import { z } from
     *  "zod"`), which has no file in the project. */
    readonly status: "resolved" | "library" | "unresolved"
    /** The file it names, as an absolute path, when it is resolved. Not
     *  every one is in `DependencyGraph.modules`: without an entry no Luau
     *  module is. */
    readonly target?: string
    /** Nothing is loaded for it at runtime: it is an `import type` or an
     *  `export type`, or no name it imports is read as a value. */
    readonly typeOnly: boolean
    /** What it takes from the module. Empty for `import "./setup"`, which
     *  only runs it. */
    readonly names: readonly ImportedName[]
    /** Where the specifier is written. */
    readonly line: number
    readonly column: number
}

export interface ImportedName {
    /** The name the module exports it as; `"default"`, or `"*"` for all of them. */
    readonly name: string
    /** The name it has in this file — or, for `export ... from`, the name it
     *  is exported again as. Absent for `export *` and `import()`. */
    readonly as?: string
    /** It is never read as a value here. A name in `export { a } from` counts
     *  as a value unless that is `export type`, as it does in the build. */
    readonly typeOnly: boolean
    readonly line: number
    readonly column: number
}

/** What imports what, without type checking or compiling anything. */
export function analyzeDependencies(options: DependencyOptions): DependencyAnalysis {
    const { config, problems, root, entry } = projectOf(options)
    const diagnostics = problems.map(configDiagnostic)
    const walking = { config, root, includeTypeImports: options.includeTypeImports ?? false, resolveModule: moduleResolver(config) }
    const linked = entry !== undefined ? walkLinked(entry, { ...walking, inputs: new Set() }) : undefined
    const walked = linked ?? walkProject(tiluaFiles(resolve(config?.rootDir ?? root)), walking)
    for (const { problem } of walked.files.values()) if (problem) diagnostics.push(problem)
    for (const file of linked ? linked.graph.modules.keys() : []) if (isLuauFile(file)) diagnostics.push(...luauProblems(file, linked!.links.luauAt(file)))
    return { ...walked.graph, diagnostics }
}

/** Why the Luau module at `file` cannot be built. */
export function luauProblems(file: string, source: { readonly errors: readonly { text: string; line: number; column: number }[] } | undefined): BundleDiagnostic[] {
    if (!source) return [{ file, message: "Cannot read file", line: 1, column: 1, category: "module" }]
    return source.errors.map(({ text, line, column }) => ({ file, message: text, line, column, category: "syntax" }))
}

export interface Project {
    readonly config?: TiluaConfig
    readonly problems: readonly ConfigProblem[]
    /** The folder modules are named from. */
    readonly root: string
    readonly entry?: string
    /** The entry, or where a config would be: the file the config was looked for from. */
    readonly from: string
}

/** The project a build or an analysis is of. */
export function projectOf(
    options: { readonly entry?: string; readonly config?: ConfigInput; readonly root?: string },
    /** Without an entry, the folder whose config applies, before `root`. */
    folder?: string,
): Project {
    const entry = options.entry !== undefined ? resolve(options.entry) : undefined
    // Without an entry, the config is the one above the folder the build
    // runs in (or `root`): a config there is what the files are under.
    const from = entry ?? resolve(folder ?? options.root ?? process.cwd(), "tilua.config.json")
    const inline = options.config !== undefined && typeof options.config !== "string"
    const { config, problems } = resolveConfig(options.config, from, options.root ?? (inline ? dirname(from) : process.cwd()))
    return { config, problems, root: resolve(options.root ?? config?.directory ?? dirname(from)), entry, from }
}

export function configDiagnostic(p: ConfigProblem): BundleDiagnostic {
    return { file: p.file, message: p.message, line: p.line ?? 1, column: p.column ?? 1, category: "config" }
}

/** What a build takes from a file's text and the config alone. Plain data: it
 *  is kept from one build to the next (cache.ts). */
export interface FileFacts {
    /** The file's `stampOf` when it had this text. */
    readonly stamp?: string
    readonly text: string
    readonly directives?: Directives
    readonly sites: readonly ImportSite[]
    /** What `analyzeScopes` reports: an assignment to an import, and such. */
    readonly scopeProblems: readonly { readonly message: string; readonly line: number; readonly column: number }[]
    /** Every name it mentions. */
    readonly names: readonly string[]
}

/** A file the walk reached. */
export interface WalkedFile {
    readonly file: string
    readonly name: string
    /** Absent when the file cannot be built. */
    readonly facts?: FileFacts
    /** The file, parsed when it is first asked for. Not for one that could
     *  not be read. */
    readonly program: () => Program
    readonly scopes: () => ScopeAnalysis
    /** Why it cannot be built. */
    readonly problem?: BundleDiagnostic
    readonly readable: boolean
    /** Reached only through a definitions file, or one itself: read for its
     *  types, and never part of a build. */
    readonly declaration: boolean
}

/** The file `specifier` names from `file`, if it exists. */
export type ModuleResolver = (file: string, specifier: string) => string | undefined

/** `resolveModulePath`, remembering its answers. A build asks where the same
 *  imports lead at every step, and each answer is a file looked for on the
 *  disk. For one build only: a file made or removed changes the answers.
 *  `answered` is what another thread of the build was told. */
export function moduleResolver(config: TiluaConfig | undefined, answered?: Targets): ModuleResolver {
    const exists = new Map<string, boolean>()
    // Asked only whether a file is there, so none is read to say so.
    const host: ProjectHost = {
        readFile(path) {
            let found = exists.get(path)
            if (found === undefined) exists.set(path, found = statSync(path, { throwIfNoEntry: false })?.isFile() ?? false)
            return found ? "" : undefined
        },
    }
    const answers = new Map<string, Map<string, string | undefined>>()
    return (file, specifier) => {
        const known = answered?.[file]?.[specifier]
        if (known !== undefined) return known ?? undefined
        let from = answers.get(file)
        if (!from) answers.set(file, from = new Map())
        if (!from.has(specifier)) from.set(specifier, resolveModulePath(file, specifier, config, host, { luau: true }))
        return from.get(specifier)
    }
}

export interface WalkOptions {
    readonly config?: TiluaConfig
    readonly root: string
    readonly includeTypeImports: boolean
    readonly resolveModule?: ModuleResolver
    /** Where the type libraries are looked for: `packageHost`. */
    readonly packages?: ProjectHost
    /** What an earlier build read in a file. Used if its text is the same. */
    readonly known?: (file: string) => FileFacts | undefined
    /** What is `known` was read by this build, and is not looked at again. */
    readonly trusted?: boolean
}

export function walkProject(entries: readonly string[], options: WalkOptions): { files: Map<string, WalkedFile>; graph: DependencyGraph } {
    const { config, root, resolveModule = moduleResolver(config), packages = packageHost(), known, trusted } = options
    const files = new Map<string, WalkedFile>()
    const found = new Map<string, { site: ImportSite; target?: string }[]>()
    // Definitions files wait until everything reached without one is known:
    // the rest, in this order, are the modules of a build.
    const queue = [...entries]
    const definitions: string[] = []
    const visit = (file: string, declaration: boolean): void => {
        const name = relative(root, file).replace(/\\/g, "/").replace(/\.tilua$/, "")
        let facts = trusted ? known?.(file) : unchanged(file, known?.(file))
        let sites = facts?.sites
        if (facts) {
            const { text } = facts
            const program = once(() => {
                const parsed = parseFile(file)
                return parsed.program && parsed.text === text ? parsed.program : parse(text)
            })
            const scopes = once(() => analyzeScopes(program(), { noLib: config?.noLib }))
            files.set(file, { file, name, facts, program, scopes, readable: true, declaration })
        } else {
            const parsed = parseFile(file)
            const { program, problem } = parsed
            const scopes = program && analyzeScopes(program, { noLib: config?.noLib })
            facts = scopes && factsIn(parsed, scopes)
            sites = facts?.sites ?? (program ? importSites(program, undefined) : [])
            files.set(file, { file, name, facts, program: () => program!, scopes: () => scopes!, problem, readable: program !== undefined, declaration })
        }
        const imports = sites!
            .filter(site => options.includeTypeImports || !site.typeOnly)
            .map(site => ({
                site: options.includeTypeImports ? site : { ...site, names: site.names.filter(n => !n.typeOnly) },
                target: resolveModule(file, site.specifier),
            }))
        found.set(file, imports)
        for (const { target } of imports) {
            // A Luau module is no file of this walk: what it loads, it requires
            // (`walkLinked`).
            if (target !== undefined && !isLuauFile(target)) (declaration || target.endsWith(".d.tilua") ? definitions : queue).push(target)
        }
    }
    for (const [pending, declaration] of [[queue, false], [definitions, true]] as const) {
        // `visit` adds to the list being read.
        for (const file of pending) if (!files.has(file)) visit(file, declaration)
    }

    const bare = new Set([...found.values()].flat()
        .filter(({ site, target }) => target === undefined && !/^\.\.?\//.test(site.specifier))
        .map(({ site }) => site.specifier))
    const libraries = config && bare.size ? libraryModuleIndex(resolveTypeLibraries(config, packages, bare)) : undefined

    const modules = new Map<string, ModuleDependencies>()
    for (const { file, name } of files.values()) {
        modules.set(file, {
            file, name,
            dependencies: found.get(file)!.map(({ site, target }): Dependency => ({
                specifier: site.specifier,
                kind: site.kind,
                status: target !== undefined ? "resolved" : libraries?.has(site.specifier) ? "library" : "unresolved",
                ...(target !== undefined && { target }),
                typeOnly: site.typeOnly,
                names: site.names,
                line: site.line,
                column: site.column,
            })),
        })
    }
    return { files, graph: { entries: [...entries], modules } }
}

/** What a build takes from `file`; `undefined` when it cannot be built. */
export function readFacts(file: string, noLib: boolean | undefined): FileFacts | undefined {
    const parsed = parseFile(file)
    return parsed.program && !parsed.problem ? factsIn(parsed, analyzeScopes(parsed.program, { noLib })) : undefined
}

function factsIn({ program, problem, text, directives, stamp }: ParsedFile, scopes: ScopeAnalysis): FileFacts | undefined {
    if (!program || problem) return undefined
    return {
        stamp, text, directives, sites: importSites(program, scopes), names: namesIn(program),
        scopeProblems: scopes.diagnostics.map(d => ({ message: d.message, line: d.node.line.start, column: d.node.column.start })),
    }
}

export type ImportSite = Omit<Dependency, "status" | "target">

function once<T>(make: () => T): () => T {
    let made: { value: T } | undefined
    return () => (made ??= { value: make() }).value
}

/** `facts`, if `file` still has the text they are of. */
function unchanged(file: string, facts: FileFacts | undefined): FileFacts | undefined {
    if (!facts) return undefined
    const stamp = stampOf(file)
    if (stamp === undefined) return undefined
    if (stamp === facts.stamp) return facts
    // Written again as it was: a checkout, or a save that changed nothing.
    try {
        return readFileSync(file, "utf8") === facts.text ? { ...facts, stamp } : undefined
    } catch {
        return undefined
    }
}

/** Every module a file names, and what it takes from each. Without `scopes`,
 *  only what is written `import type` or `export type` is `typeOnly`: in a
 *  file that did not parse, what reads a name may be what is missing. */
function importSites(program: Program, scopes: ScopeAnalysis | undefined): ImportSite[] {
    const sites: ImportSite[] = []
    const at = (node: { line: { start: number }; column: { start: number } }) => ({ line: node.line.start, column: node.column.start })
    const add = (kind: Dependency["kind"], source: StringLiteral, typeOnly: boolean, names: ImportedName[]): void => {
        sites.push({ specifier: source.value, kind, typeOnly, names, ...at(source) })
    }
    const read = new Set<object>()
    for (const binding of scopes?.bindings.values() ?? []) {
        if (binding.declarationNode && binding.references.length) read.add(binding.declarationNode)
    }
    for (const statement of program.body.statements) {
        if (statement.type === "ImportStatement") {
            const name = (imported: string, node: Identifier, local: Identifier): ImportedName => ({
                name: imported, as: local.name,
                typeOnly: statement.isTypeOnly === true || (scopes !== undefined && !read.has(local)),
                ...at(node),
            })
            const { defaultImport, namespaceImport } = statement
            const names = [
                ...(defaultImport ? [name("default", defaultImport, defaultImport)] : []),
                ...(namespaceImport ? [name("*", namespaceImport, namespaceImport)] : []),
                ...statement.specifiers.map(s => name(s.imported.name, s.imported, s.local)),
            ]
            add("import", statement.source, statement.isTypeOnly === true || (names.length > 0 && names.every(n => n.typeOnly)), names)
        } else if (statement.type === "ExportNamedStatement" && statement.source) {
            const typeOnly = statement.typeOnly === true
            add("export", statement.source, typeOnly, statement.specifiers.map(s => ({
                name: s.local.name, as: s.exported.name, typeOnly, ...at(s.local),
            })))
        } else if (statement.type === "ExportAllStatement") {
            add("export", statement.source, false, [{ name: "*", typeOnly: false, ...at(statement) }])
        }
    }
    for (const node of importExpressions(program)) {
        if (node.source.type === "StringLiteral") add("dynamic", node.source, false, [{ name: "*", typeOnly: false, ...at(node) }])
    }
    return sites
}

/** Every `.tilua` file under `folder` — not a definitions file, and nothing
 *  under `node_modules` or a hidden folder — in path order. */
export function tiluaFiles(folder: string): string[] {
    const found: string[] = []
    const walk = (at: string): void => {
        let entries
        try {
            entries = readdirSync(at, { withFileTypes: true })
        } catch {
            return
        }
        for (const item of entries) {
            if (item.name.startsWith(".")) continue
            const path = join(at, item.name)
            if (item.isDirectory()) {
                if (item.name !== "node_modules") walk(path)
            } else if (item.name.endsWith(".tilua") && !item.name.endsWith(".d.tilua")) {
                found.push(path)
            }
        }
    }
    walk(folder)
    return found.sort()
}

/** A file's size and when it was last written — what says whether anything
 *  remembered about it still holds. An unreadable file has no stamp, and
 *  nothing about it is kept. */
export function stampOf(file: string): string | undefined {
    try {
        const at = statSync(file, { throwIfNoEntry: false })
        return at && `${at.size}:${at.mtimeMs}`
    } catch {
        return undefined
    }
}

/** `nodeHost`, keeping what it read of installed packages in this process:
 *  every build asks for all of a library's definitions to find it.
 *
 *  For one build only: it looks at the disk once for each file, and does not
 *  look again for one that was not there. Every dependency of the project that
 *  is no type library is looked for in each folder up to the root, so nearly
 *  all it is asked for is in a `node_modules` or a package that does not exist. */
export function packageHost(): ProjectHost {
    const texts = new Map<string, string | undefined>()
    const folders = new Map<string, boolean>()
    const isFolder = (path: string): boolean => {
        let found = folders.get(path)
        if (found === undefined) {
            try {
                found = statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
            } catch {
                found = false
            }
            folders.set(path, found)
        }
        return found
    }
    const read = (path: string, [folder, modules]: RegExpExecArray): string | undefined => {
        if (!isFolder(modules) || !isFolder(folder)) return undefined
        const stamp = stampOf(path)
        if (stamp === undefined) return undefined
        let kept = packageTexts.get(path)
        if (kept?.stamp !== stamp) packageTexts.set(path, kept = { stamp, text: nodeHost.readFile(path) })
        return kept.text
    }
    return {
        ...nodeHost,
        readFile(path) {
            const installed = PACKAGE_FOLDER.exec(path)
            if (!installed) return nodeHost.readFile(path)
            if (!texts.has(path)) texts.set(path, read(path, installed))
            return texts.get(path)
        },
    }
}
/** The folder of the package a file is in, and the `node_modules` that is in. */
const PACKAGE_FOLDER = /^(.*[\\/]node_modules)[\\/](?:@[^\\/]+[\\/])?[^\\/]+(?=[\\/])/
const packageTexts = new Map<string, { readonly stamp: string; readonly text: string | undefined }>()

interface ParsedFile {
    /** With a syntax error, what could be read around it. Absent when the
     *  file could not be read. */
    readonly program?: Program
    readonly text: string
    readonly stamp?: string
    readonly directives?: Directives
    /** Why it cannot be built. */
    readonly problem?: BundleDiagnostic
}

/** Files parsed in this process, by what they were when they were read. A
 *  build that runs again — a watch, or several entry points over one project
 *  — reads each file once. */
const parsedFiles = new Map<string, { stamp: string; parsed: ParsedFile }>()

function parseFile(file: string): ParsedFile {
    const stamp = stampOf(file)
    const cached = stamp !== undefined ? parsedFiles.get(file) : undefined
    if (cached && cached.stamp === stamp) return cached.parsed
    let text: string
    try {
        text = readFileSync(file, "utf8")
    } catch {
        return { text: "", problem: { file, message: "Cannot read file", line: 1, column: 1, category: "module" } }
    }
    try {
        const parsed: ParsedFile = { program: parse(text), text, stamp, directives: directivesOf(text) }
        if (stamp !== undefined) parsedFiles.set(file, { stamp, parsed })
        return parsed
    } catch (error) {
        if (error instanceof ParseError || error instanceof LexError) {
            const { line, column } = error as unknown as { line: number; column: number }
            return { program: parseWithRecovery(text).program, text, problem: { file, message: error.message, line, column, category: "syntax" } }
        }
        throw error
    }
}
