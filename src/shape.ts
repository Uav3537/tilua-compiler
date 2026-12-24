/**
 * What of a file's code its exports' types can depend on.
 *
 * Most edits are inside a function that says what it returns, or returns
 * nothing, or in code that nothing exported mentions: no other file can tell.
 * Seeing that in the code alone saves working out the types of everything the
 * file imports only to find them the same.
 */
import type { Program, Statement } from "@tilua/parser"

/** `program` as text, but where things stand in it, the insides of the
 *  functions whose types their bodies have no say in, and the statements that
 *  nothing exported can be told by. Two versions of a file with the same shape,
 *  and the same imports, export the same. */
export function shapeOf(program: Program): string {
    const parts = program.body.statements.map(statement => ({
        text: textOf(statement), statement, declares: declaredBy(statement), writes: once(() => namesIn(insideOf(statement).written)),
        names: once(() => namesIn(statement)),
    }))
    /** Every name of the file's own, which is what a statement can be about. */
    const own = new Set(parts.flatMap(part => part.declares ?? [...namesIn(part.statement)]))
    const reached = new Set<string>()
    const kept = new Set<object>()
    const reach = (part: typeof parts[number]): void => {
        kept.add(part)
        if (part.statement.type === "ImportStatement") return
        // What the shape has of it: a body left out has no say.
        for (const name of namesIn(JSON.parse(part.text))) if (own.has(name)) reached.add(name)
    }
    for (const part of parts) if (part.declares === undefined || isExported(part.statement) || part.statement.type === "ImportStatement") reach(part)
    for (let size = -1; size !== reached.size;) {
        size = reached.size
        for (const part of parts) {
            if (kept.has(part)) continue
            // One that declares nothing may still narrow what it mentions:
            // `if (!part) error()`.
            const about = part.declares!.length ? [...part.declares!, ...part.writes()] : part.names()
            for (const name of about) {
                if (!reached.has(name)) continue
                reach(part)
                break
            }
        }
    }
    return parts.flatMap(part => (kept.has(part) ? [part.text] : [])).join("\n")
}

function once<T>(make: () => T): () => T {
    let made: { value: T } | undefined
    return () => (made ??= { value: make() }).value
}

const isExported = (statement: Statement): boolean => statement.type.startsWith("Export")

/** The names a statement of the file declares: none for one that only runs, and
 *  `undefined` for one whose names are not known here, which is always kept. */
function declaredBy(statement: Statement): string[] | undefined {
    switch (statement.type) {
        case "VariableDeclaration":
        case "FunctionDeclaration":
        case "ClassDeclaration":
        case "TypeAliasStatement":
            return [...namesIn((statement as { name?: unknown }).name)]
        case "ImportStatement":
            return [...namesIn([statement.defaultImport, statement.namespaceImport, statement.specifiers.map(s => s.local)])]
        case "ExportStatement":
            return declaredBy(statement.declaration as Statement)
        case "ExportTypeAliasStatement":
            return declaredBy(statement.alias as Statement)
        case "FunctionDeclarationStatement":
        case "AssignmentStatement":
        case "CompoundAssignmentStatement":
        case "CallStatement":
        case "ExpressionStatement":
        case "DoStatement":
        case "WhileStatement":
        case "RepeatStatement":
        case "IfStatement":
        case "NumericForStatement":
        case "GenericForStatement":
        case "ThrowStatement":
        case "TryStatement":
            return []
        default:
            return undefined
    }
}

/** Every text in `value`, and each part of one with dots in it (`z.infer`):
 *  whatever the names in it are, they are among these. */
function namesIn(value: unknown): Set<string> {
    const found = new Set<string>()
    const visit = (at: unknown): void => {
        if (typeof at === "string") {
            found.add(at)
            if (at.includes(".")) for (const part of at.split(".")) found.add(part)
        } else if (Array.isArray(at)) at.forEach(visit)
        else if (at && typeof at === "object") {
            for (const key in at) if (key !== "line" && key !== "column" && key !== "type") visit((at as Record<string, unknown>)[key])
        }
    }
    visit(value)
    return found
}

function textOf(statement: Statement): string {
    return JSON.stringify(statement, function (this: { type?: string; returnType?: unknown; predicate?: unknown }, key, value: unknown) {
        if (key === "line" || key === "column") return undefined
        if (key === "body" && this.type === "FunctionBody") {
            const { returned, exits, written } = insideOf(value)
            // With no type written it returns what its `return`s do.
            if (this.returnType || this.predicate || !returned) return { exits, written }
        }
        return value
    })
}

/** What a function's body does that shows outside: whether it returns a value,
 *  whether it returns at all, and what it writes to — a variable of the file
 *  that a function writes to is not narrowed the way another is. */
function insideOf(body: unknown): { returned: boolean; exits: boolean; written: unknown[] } {
    const found = { returned: false, exits: false, written: [] as unknown[] }
    const visit = (value: unknown, nested: boolean): void => {
        if (!value || typeof value !== "object") return
        if (Array.isArray(value)) {
            for (const item of value) visit(item, nested)
            return
        }
        const node = value as Record<string, unknown> & { type?: string }
        if (node.type === "ReturnStatement" && !nested) {
            found.exits = true
            if (Object.keys(node).some(key => key !== "type" && key !== "line" && key !== "column" && hasValue(node[key]))) found.returned = true
        }
        if (node.type === "FunctionDeclarationStatement") found.written.push(node.target)
        if (node.type === "AssignmentStatement" || node.type === "CompoundAssignmentStatement") found.written.push(node.targets ?? node.target)
        const inner = nested || node.type === "FunctionBody"
        for (const key in node) if (key !== "line" && key !== "column") visit(node[key], inner)
    }
    visit(body, false)
    return found
}

const hasValue = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null)
