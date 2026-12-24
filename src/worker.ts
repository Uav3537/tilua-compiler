/** One thread of a build: does what `Team` asks of it (parallel.ts). */
import { parentPort } from "node:worker_threads"
import { buildPart, readLibraries } from "./bundle.js"
import { readFacts, type FileFacts } from "./dependencies.js"
import type { Reply, Task } from "./parallel.js"

async function answer(task: Task): Promise<unknown> {
    if (task.kind === "part") return buildPart(task)
    return task.files.flatMap((file): [string, FileFacts][] => {
        const facts = readFacts(file, task.noLib)
        return facts ? [[file, facts]] : []
    })
}

parentPort!.on("message", (task: Task) => {
    answer(task).then(
        (result): Reply => ({ result }),
        (error: unknown): Reply => ({ error: String(error) }),
    ).then(reply => {
        parentPort!.postMessage(reply)
        // Checking needs these, whichever files it is of: read while the
        // build puts together what the threads found.
        if (task.kind === "facts" && "result" in reply) {
            readLibraries(task.options, task.folder, (reply.result as [string, FileFacts][]).flatMap(([, { sites }]) => sites.map(site => site.specifier)))
        }
    }).catch(() => {
        // What cannot be read now is reported when it is needed.
    })
})
