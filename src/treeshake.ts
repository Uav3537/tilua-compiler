/**
 * Tree shaking: what of a project the entry never reaches is left out of the
 * bundle (the config's `"treeShaking": true`).
 *
 * A module's top-level statement is kept when it does something as the module
 * runs — a call, an assignment, a loop — or when something kept reads what it
 * declares. An export is read when a module that is kept imports it, and the
 * entry's exports always are. What is left over is a declaration nobody reads
 * whose value costs nothing to leave unmade — a function, a class, a `const`
 * of a literal — and it goes. A module none of whose exports are read, and
 * that does nothing as it runs, is not required at all, and is not bundled.
 *
 * Reading is followed across modules until nothing more is found to be read:
 * `import { a }` reads `a`, `M.a` reads `a` of `import * as M`, and anything
 * else done with a namespace — passing it on, `import("./x")` — reads every
 * export. `export { a } from` and `export * from` pass a read on.
 *
 * Luau's own runtime tables are shaken too, member by member, once the
 * modules are lowered (`SharedRuntime.shake`).
 */
import type * as T from "@tilua/parser"
import type { BindingId, ScopeAnalysis } from "@tilua/parser"

export interface ShakeModule {
    readonly file: string
    readonly program: T.Program
    readonly scopes: ScopeAnalysis
    /** The module an import names, if it is one of the bundle's. */
    resolve(specifier: string): string | undefined
}

/** What lowering a module is told. */
export interface ShakenModule {
    /** Top-level statements left out. */
    readonly removed: ReadonlySet<object>
    /** References that sit in what was left out: they read nothing. */
    readonly dead: ReadonlySet<object>
}

export interface Shaken {
    readonly modules: ReadonlyMap<string, ShakenModule>
    /** Modules that do something as they run: one imported for nothing it
     *  exports still runs, as an ES module does. */
    readonly sideEffects: ReadonlySet<string>
    /** Modules the bundle needs at all. */
    readonly required: ReadonlySet<string>
}

type Node = { type?: string; [key: string]: unknown }

/** Every node under `node`, `skip` deciding which subtrees are not entered. */
function walk(node: unknown, visit: (node: Node, parent: Node | undefined) => boolean | void, parent?: Node): void {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
        for (const item of node) walk(item, visit, parent)
        return
    }
    const n = node as Node
    const typed = typeof n.type === "string"
    if (typed && visit(n, parent) === false) return
    const next = typed ? n : parent
    for (const key in n) {
        if (key === "line" || key === "column") continue
        const child = n[key]
        if (child && typeof child === "object") walk(child, visit, next)
    }
}

/** Does making this value run anything? A call does, and so may building a
 *  class whose statics are calls; reading a name, writing a literal or
 *  making a function does not. A function's body runs when it is called,
 *  not here. */
function pure(expression: unknown): boolean {
    let ok = true
    walk(expression, node => {
        if (!ok) return false
        switch (node.type) {
            case "CallExpression":
            case "MethodCallExpression":
            case "ImportExpression":
            case "SuperExpression":
                ok = false
                return false
            case "FunctionExpression":
            case "FunctionBody":
            case "ClassMethod":
            case "ClassAccessor":
            case "ClassConstructor":
                return false
            case "ClassField":
                // An instance's field is made with the instance.
                if (!node.isStatic) return false
        }
    })
    return ok
}

/** The statement a top-level `export` wraps, or the statement itself. */
function declarationOf(statement: T.Statement): T.Statement {
    return statement.type === "ExportStatement" ? statement.declaration as T.Statement : statement
}

/** Can this top-level statement be left out when nothing reads it? */
function removable(statement: T.Statement): boolean {
    const declaration = declarationOf(statement)
    switch (declaration.type) {
        case "FunctionDeclaration":
            return true
        case "ClassDeclaration":
            return pure(declaration)
        case "VariableDeclaration":
            return declaration.init === undefined || pure(declaration.init)
        case "ExportDefaultStatement":
            return pure(declaration.declaration)
        default:
            return false
    }
}

/** Is this top-level statement only there for the types, or for linking —
 *  run by nothing, kept by nothing? */
function structural(statement: T.Statement): boolean {
    switch (statement.type) {
        case "TypeAliasStatement":
        case "ExportTypeAliasStatement":
        case "DeclareStatement":
        case "DeclareClassStatement":
        case "DeclareMetatableStatement":
        case "ImportStatement":
        case "ExportNamedStatement":
        case "ExportAllStatement":
            return true
        default:
            return false
    }
}

/** The names a top-level statement exports. */
function exportedNames(statement: T.Statement): string[] {
    switch (statement.type) {
        case "ExportStatement": {
            const declaration = statement.declaration
            if (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") return [declaration.name.name]
            const names: string[] = []
            walk(declaration.name, node => { if (node.type === "IdentifierPattern") names.push(node.name as string) })
            return names
        }
        case "ExportDefaultStatement":
            return ["default"]
        default:
            return []
    }
}

/** What keeping a top-level statement makes needed: other top-level
 *  statements of its module, and exports of the modules it imports from. */
interface Reads {
    readonly statements: ReadonlySet<T.Statement>
    /** An export name read of a module; `*` for every one of them. */
    readonly exports: readonly { target: string; name: string }[]
}

/** What reading one of a module's own export names makes needed. */
interface ExportRule {
    readonly keep?: T.Statement
    readonly read?: { target: string; name: string }
}

interface ModuleFacts {
    readonly module: ShakeModule
    readonly tops: readonly T.Statement[]
    /** Top-level statements kept whatever is read: they do something as the
     *  module runs. */
    readonly running: readonly T.Statement[]
    /** Modules this one imports, the import bringing in names or not. */
    readonly importsFrom: readonly string[]
    /** Modules imported for nothing at all: `import "./setup"`. */
    readonly bare: readonly string[]
    /** What each of the module's own export names leads to. */
    readonly exports: ReadonlyMap<string, readonly ExportRule[]>
    /** `export * from` targets. */
    readonly stars: readonly string[]
    /** The top-level statement each top-level binding is declared by. */
    readonly declaredBy: ReadonlyMap<BindingId, T.Statement>
    /** What each imported binding is: a module, and the export it names —
     *  `*` for the whole namespace. */
    readonly imported: ReadonlyMap<BindingId, { target: string; name: string }>
    readonly sideEffects: boolean
}

function factsOf(module: ShakeModule): ModuleFacts {
    const tops = module.program.body.statements
    const byNode = new Map<object, BindingId>()
    for (const binding of module.scopes.bindings.values()) {
        if (binding.declarationNode) byNode.set(binding.declarationNode, binding.id)
    }
    const declaredBy = new Map<BindingId, T.Statement>()
    const imported = new Map<BindingId, { target: string; name: string }>()
    /** Top-level statements by a name they declare, for `export { a }`. */
    const byName = new Map<string, T.Statement>()
    const importsFrom: string[] = []
    const bare: string[] = []
    const running: T.Statement[] = []
    for (const statement of tops) {
        if (!structural(statement) && !removable(statement)) running.push(statement)
        const declaration = declarationOf(statement)
        const declare = (node: object | undefined, name: string): void => {
            if (!byName.has(name)) byName.set(name, statement)
            const id = node && byNode.get(node)
            if (id !== undefined) declaredBy.set(id, statement)
        }
        if (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") declare(declaration.name, declaration.name.name)
        else if (declaration.type === "VariableDeclaration") {
            walk(declaration.name, node => { if (node.type === "IdentifierPattern") declare(node, node.name as string) })
        } else if (declaration.type === "ImportStatement" && !declaration.isTypeOnly) {
            const target = module.resolve(declaration.source.value)
            if (target === undefined) continue
            importsFrom.push(target)
            if (!declaration.defaultImport && !declaration.namespaceImport && !declaration.specifiers.length) bare.push(target)
            const add = (node: object | undefined, name: string): void => {
                const id = node && byNode.get(node)
                if (id !== undefined) imported.set(id, { target, name })
            }
            if (declaration.defaultImport) add(declaration.defaultImport, "default")
            if (declaration.namespaceImport) add(declaration.namespaceImport, "*")
            for (const s of declaration.specifiers) add(s.local, s.imported.name)
        }
    }

    const exports = new Map<string, ExportRule[]>()
    const rule = (name: string, what: ExportRule): void => {
        const rules = exports.get(name)
        if (rules) rules.push(what)
        else exports.set(name, [what])
    }
    const stars: string[] = []
    for (const statement of tops) {
        for (const name of exportedNames(statement)) rule(name, { keep: statement })
        if (statement.type === "ExportNamedStatement") {
            const target = statement.source ? module.resolve(statement.source.value) : undefined
            for (const s of statement.specifiers) {
                // A type-only export is still one of the module's own names;
                // reading it reads nothing.
                if (statement.typeOnly) rule(s.exported.name, {})
                else if (statement.source) rule(s.exported.name, target !== undefined ? { read: { target, name: s.local.name } } : {})
                else {
                    // `export { a as b }`: what declares `a`, or the import it is.
                    const id = module.scopes.bindingOf.get(s.local as T.Identifier)
                    const own = (id !== undefined ? declaredBy.get(id) : undefined) ?? byName.get(s.local.name)
                    rule(s.exported.name, { keep: own, read: id !== undefined ? imported.get(id) : undefined })
                }
            }
        }
        if (statement.type === "ExportAllStatement") {
            const target = module.resolve(statement.source.value)
            if (target !== undefined) stars.push(target)
        }
    }
    return { module, tops, running, importsFrom, bare, exports, stars, declaredBy, imported, sideEffects: running.length > 0 }
}

/** What `statement` reads, here and in the modules it imports from. */
function readsOf(f: ModuleFacts, statement: T.Statement): Reads {
    const statements = new Set<T.Statement>()
    const exports: { target: string; name: string }[] = []
    const { scopes, resolve } = f.module
    walk(statement, (node, parent) => {
        if (node.type === "ImportExpression") {
            const source = node.source as Node
            const target = source?.type === "StringLiteral" ? resolve(source.value as string) : undefined
            if (target !== undefined) exports.push({ target, name: "*" })
            return
        }
        if (node.type !== "Identifier") return
        const id = scopes.bindingOf.get(node as unknown as T.Identifier)
        if (id === undefined) return
        const declaring = f.declaredBy.get(id)
        if (declaring && declaring !== statement) statements.add(declaring)
        const from = f.imported.get(id)
        if (!from) return
        if (from.name !== "*") return void exports.push(from)
        // `M.a` reads `a`; anything else done with `M` reads it all.
        if (parent?.type === "MemberExpression" && parent.object === node) {
            exports.push({ target: from.target, name: (parent.property as Node).name as string })
        } else exports.push({ target: from.target, name: "*" })
    })
    return { statements, exports }
}

/**
 * What the entries need — the build's, and each module a `require` loads, whose
 * reader is handed all its exports — found in one pass: a worklist of what has just become
 * needed — a module, one of its exports, a statement — each handled the first
 * time it is reached and never again. A statement is walked for what it reads
 * when it is first kept, so the project is walked once at most, however long
 * its chains of imports.
 */
export function treeShake(modules: readonly ShakeModule[], entries: Iterable<string>): Shaken {
    const facts = new Map(modules.map(m => [m.file, factsOf(m)]))
    /** What of each module is read: export names, or `"all"`. */
    const used = new Map<string, Set<string> | "all">()
    const live = new Map<string, Set<T.Statement>>()
    const required = new Set<string>()
    const work: (() => void)[] = []

    const require = (file: string): void => {
        const f = facts.get(file)
        if (!f || required.has(file)) return
        required.add(file)
        live.set(file, new Set())
        for (const statement of f.running) keep(f, statement)
        // `import "./setup"` runs it for what it does — and so does any
        // import of a module that does something as it runs, whatever of it
        // is read.
        for (const target of f.bare) work.push(() => require(target))
        for (const target of f.importsFrom) if (facts.get(target)?.sideEffects) work.push(() => require(target))
    }
    const keep = (f: ModuleFacts, statement: T.Statement | undefined): void => {
        if (!statement) return
        const kept = live.get(f.module.file)!
        if (kept.has(statement)) return
        kept.add(statement)
        work.push(() => {
            const reads = readsOf(f, statement)
            for (const declaring of reads.statements) keep(f, declaring)
            for (const { target, name } of reads.exports) read(target, name)
        })
    }
    /** `name` of `f` is read: what it is made of is kept. */
    const apply = (f: ModuleFacts, name: string): void => {
        const rules = f.exports.get(name)
        for (const { keep: statement, read: from } of rules ?? []) {
            keep(f, statement)
            if (from) read(from.target, from.name)
        }
        // `export *` passes on what the module does not export itself, and
        // never `default`.
        if (!rules && name !== "default") for (const target of f.stars) read(target, name)
    }
    const read = (file: string, name: string): void => {
        const f = facts.get(file)
        if (!f) return
        require(file)
        const now = used.get(file)
        if (now === "all") return
        if (name === "*") {
            used.set(file, "all")
            for (const own of f.exports.keys()) if (!now?.has(own)) apply(f, own)
            for (const target of f.stars) read(target, "*")
            return
        }
        if (now?.has(name)) return
        if (now) now.add(name)
        else used.set(file, new Set([name]))
        apply(f, name)
    }

    for (const entry of entries) read(entry, "*")
    for (let task = work.pop(); task; task = work.pop()) task()

    const shaken = new Map<string, ShakenModule>()
    for (const [file, f] of facts) {
        const kept = live.get(file)
        const removed = new Set<object>(f.tops.filter(s => !kept?.has(s) && removable(s)))
        const dead = new Set<object>()
        for (const statement of removed) walk(statement, node => { if (node.type === "Identifier") dead.add(node) })
        shaken.set(file, { removed, dead })
    }
    return {
        modules: shaken,
        sideEffects: new Set([...facts].filter(([, f]) => f.sideEffects).map(([file]) => file)),
        required,
    }
}
