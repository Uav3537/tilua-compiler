/**
 * Minifying names: every local of the output — a module's own, a parameter, a
 * runtime helper, the bundle's `G` — is renamed to the shortest name free
 * where it is declared. A global is never renamed, and no local is renamed to
 * a global the chunk reads anywhere, so what a name meant it still means.
 *
 * A name is free where a local is declared when no local visible there has
 * it: what the new local's scope reads from outside is visible there, so
 * nothing it reads is shadowed; and a local declared further out afterwards
 * cannot be read inside the scope at all. So a scope's locals can take the
 * names of a sibling scope's, which is most of what makes them short.
 *
 * The tree is copied first: the lowering shares nodes between places (one
 * `G.require` for every import), and a shared node renamed in one place
 * would be renamed in all of them.
 */
import type * as L from "luau-parser"

const KEYWORDS = new Set([
    "and", "break", "do", "else", "elseif", "end", "false", "for", "function", "if", "in", "local", "nil", "not", "or",
    "repeat", "return", "then", "true", "until", "while",
    // Luau's contextual keywords, and the implicit parameter of a method.
    "continue", "type", "export", "typeof", "self",
])

const FIRST = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_"
const REST = `${FIRST}0123456789`

/** The `index`th shortest name. */
function nameAt(index: number): string {
    let name = FIRST[index % FIRST.length]
    index = Math.floor(index / FIRST.length)
    while (index > 0) {
        index--
        name += REST[index % REST.length]
        index = Math.floor(index / REST.length)
    }
    return name
}

/** A deep copy that shares no node. */
function copy<T>(value: T): T {
    if (!value || typeof value !== "object") return value
    if (Array.isArray(value)) return value.map(copy) as T
    const out: Record<string, unknown> = {}
    for (const key in value) out[key] = copy((value as Record<string, unknown>)[key])
    return out as T
}

interface Scope {
    readonly parent?: Scope
    /** Each local by the name it was written with. */
    readonly names: Map<string, string>
    /** The new names taken here, given up when the scope ends. */
    readonly taken: string[]
}

class Renamer {
    /** The new names of every local visible right now, counted: a name may be
     *  taken again in the same scope by a redeclaration. */
    private readonly visible = new Map<string, number>()
    private scope: Scope = { names: new Map(), taken: [] }

    /**
     * @param globals Names never to give a local. `undefined` on the first
     *     pass, which only finds them: every name read that no local declares.
     */
    constructor(private readonly globals: Set<string> | undefined, private readonly found: Set<string>) {}

    private open(): void {
        this.scope = { parent: this.scope, names: new Map(), taken: [] }
    }

    private close(): void {
        for (const name of this.scope.taken) {
            const count = this.visible.get(name)! - 1
            if (count) this.visible.set(name, count)
            else this.visible.delete(name)
        }
        this.scope = this.scope.parent!
    }

    /** A local is declared: its new name, the shortest free one. */
    private declare(original: string, fixed = false): string {
        let name = original
        if (this.globals && !fixed) {
            for (let i = 0; ; i++) {
                name = nameAt(i)
                if (!KEYWORDS.has(name) && !this.globals.has(name) && !this.visible.has(name)) break
            }
        }
        this.scope.names.set(original, name)
        this.scope.taken.push(name)
        this.visible.set(name, (this.visible.get(name) ?? 0) + 1)
        return name
    }

    private reference(node: L.Identifier): void {
        for (let scope: Scope | undefined = this.scope; scope; scope = scope.parent) {
            const name = scope.names.get(node.name)
            if (name !== undefined) {
                if (this.globals) node.name = name
                return
            }
        }
        this.found.add(node.name)
    }

    block(block: L.Block): void {
        this.open()
        this.statements(block.statements)
        this.close()
    }

    statements(statements: readonly L.Statement[]): void {
        for (const statement of statements) this.statement(statement)
    }

    private body(func: L.FunctionBody, method: boolean): void {
        this.open()
        // A method's receiver is `self`, never renamed: the parser may list it
        // as the first parameter (luau-parser does), and the printer leaves out
        // only a first parameter still called `self` after the `:`.
        const params = method && func.params[0]?.name === "self" ? func.params.slice(1) : func.params
        if (method) this.declare("self", true)
        for (const param of params) param.name = this.declare(param.name)
        this.types(func.varargTypeAnnotation)
        this.types(func.returnType)
        for (const param of func.params) this.types(param.typeAnnotation)
        // The body is a block of its own in Lua, but a local of it cannot
        // shadow a parameter usefully either way: one scope.
        this.statements(func.body.statements)
        this.close()
    }

    /** Type annotations name types, not locals — except `typeof(x)`. */
    private types(node: unknown): void {
        if (!node || typeof node !== "object") return
        if (Array.isArray(node)) return node.forEach(n => this.types(n))
        const n = node as { type?: string; expression?: L.Expression }
        if (n.type === "TypeofTypeNode") return this.expression(n.expression!)
        for (const key in n) {
            if (key !== "line" && key !== "column") this.types((n as Record<string, unknown>)[key])
        }
    }

    private statement(s: L.Statement): void {
        switch (s.type) {
            case "LocalStatement":
                for (const value of s.init) this.expression(value)
                for (const name of s.names) {
                    this.types(name.typeAnnotation)
                    name.name = this.declare(name.name)
                }
                return
            case "LocalFunctionStatement":
                s.name.name = this.declare(s.name.name)
                return this.body(s.func, false)
            case "FunctionDeclarationStatement":
                this.reference(s.target.base)
                return this.body(s.func, s.isMethod || s.target.method !== undefined)
            case "AssignmentStatement":
                for (const value of s.values) this.expression(value)
                for (const target of s.targets) this.expression(target)
                return
            case "CompoundAssignmentStatement":
                this.expression(s.value)
                return this.expression(s.target)
            case "CallStatement":
                return this.expression(s.expression)
            case "DoStatement":
                return this.block(s.body)
            case "WhileStatement":
                this.expression(s.condition)
                return this.block(s.body)
            case "RepeatStatement":
                // `until` reads the body's locals.
                this.open()
                this.statements(s.body.statements)
                this.expression(s.condition)
                return this.close()
            case "IfStatement":
                for (const clause of s.clauses) {
                    this.expression(clause.condition)
                    this.block(clause.body)
                }
                if (s.alternate) this.block(s.alternate)
                return
            case "NumericForStatement":
                this.expression(s.start)
                this.expression(s.end)
                if (s.step) this.expression(s.step)
                this.open()
                this.types(s.variable.typeAnnotation)
                s.variable.name = this.declare(s.variable.name)
                this.statements(s.body.statements)
                return this.close()
            case "GenericForStatement":
                for (const iterator of s.iterators) this.expression(iterator)
                this.open()
                for (const variable of s.variables) {
                    this.types(variable.typeAnnotation)
                    variable.name = this.declare(variable.name)
                }
                this.statements(s.body.statements)
                return this.close()
            case "ReturnStatement":
                for (const argument of s.arguments) this.expression(argument)
                return
            case "TypeAliasStatement":
                return this.types(s.definition)
            case "ExportTypeAliasStatement":
                return this.types(s.alias.definition)
            default:
                return
        }
    }

    private expression(e: L.Expression): void {
        switch (e.type) {
            case "Identifier":
                return this.reference(e)
            case "FunctionExpression":
                return this.body(e.func, false)
            case "TableExpression":
                for (const field of e.fields) {
                    if (field.type === "TableFieldComputed") this.expression(field.key)
                    this.expression(field.value)
                }
                return
            case "BinaryExpression":
                this.expression(e.left)
                return this.expression(e.right)
            case "UnaryExpression":
                return this.expression(e.argument)
            case "MemberExpression":
                return this.expression(e.object)
            case "IndexExpression":
                this.expression(e.object)
                return this.expression(e.index)
            case "CallExpression":
                this.expression(e.callee)
                for (const argument of e.arguments) this.expression(argument)
                return
            case "MethodCallExpression":
                this.expression(e.object)
                for (const argument of e.arguments) this.expression(argument)
                return
            case "ParenthesizedExpression":
                return this.expression(e.expression)
            case "TypeAssertionExpression":
                this.expression(e.expression)
                return this.types(e.typeAnnotation)
            case "IfElseExpression":
                for (const clause of e.clauses) {
                    this.expression(clause.condition)
                    this.expression(clause.body)
                }
                return this.expression(e.alternate)
            case "InterpolatedStringExpression":
                for (const part of e.parts) if (part.kind === "expression") this.expression(part.expression)
                return
            default:
                return
        }
    }
}

/** A program with every local renamed short: a copy, the original untouched. */
export function mangle(program: L.Program): L.Program {
    // First the names read that nothing declares — a pass that renames
    // nothing, so it reads the original — then the renaming, which keeps
    // clear of them.
    const globals = new Set<string>()
    new Renamer(undefined, globals).block(program.body)
    const out = copy(program)
    new Renamer(globals, new Set()).block(out.body)
    return out
}
