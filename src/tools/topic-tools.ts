import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { searchTerms, type TopicStore } from "../store/topic-store.js";

const scope = Type.Union([Type.Literal("global"), Type.Literal("project")]);
const target = { scope, topic: Type.String({ description: "ASCII topic name, e.g. build-and-ci." }) };
const summary = Type.String({ description: "One line (up to 120 characters), including the key takeaway.", maxLength: 120 });
const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

type ProjectMemory = { id: string; store: TopicStore };

export function registerMemoryTools(pi: ExtensionAPI, global: TopicStore, projectFor: (cwd: string) => ProjectMemory | undefined): void {
  const store = (layer: "global" | "project", cwd: string) => {
    if (layer === "global") return global;
    const project = projectFor(cwd);
    if (!project) throw new Error("There is no project here; use global scope.");
    return project.store;
  };

  pi.registerTool({
    name: "memory_read", label: "Read memory", description: "Read one saved memory topic in full.",
    parameters: Type.Object(target),
    execute: async (_id, args, _signal, _update, ctx) =>
      reply(await store(args.scope, ctx.cwd).read(args.topic)),
  });

  pi.registerTool({
    name: "memory_write", label: "Create memory", description: "Create a new durable topic. Existing topics are not overwritten.",
    parameters: Type.Object({ ...target, summary, content: Type.String() }),
    execute: async (_id, args, _signal, _update, ctx) =>
      reply(`Saved ${args.scope}/${await store(args.scope, ctx.cwd).create(args.topic, args.summary, args.content)}.`),
  });

  pi.registerTool({
    name: "memory_patch", label: "Patch memory", description: "Replace one exact body fragment, preserving unrelated text. Read the topic first.",
    parameters: Type.Object({ ...target, old_text: Type.String({ minLength: 1 }), new_text: Type.String(), summary: Type.Optional(summary) }),
    execute: async (_id, args, _signal, _update, ctx) =>
      reply(`Updated ${args.scope}/${await store(args.scope, ctx.cwd).patch(args.topic, args.old_text, args.new_text, args.summary)}.`),
  });

  pi.registerTool({
    name: "memory_delete", label: "Delete memory", description: "Delete an obsolete topic. Use only when the user authorized removal.",
    parameters: Type.Object(target),
    execute: async (_id, args, _signal, _update, ctx) =>
      reply(`Deleted ${args.scope}/${await store(args.scope, ctx.cwd).delete(args.topic)}.`),
  });

  pi.registerTool({
    name: "memory_search", label: "Search memory", description: "Find topics in global and current project memory by keywords.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1 }),
      scope: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("global"), Type.Literal("project")])),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }),
    execute: async (_id, args, _signal, _update, ctx) => {
      const terms = searchTerms(args.query);
      const project = args.scope === "global" ? undefined : projectFor(ctx.cwd);
      if (!project && args.scope === "project") throw new Error("There is no project here; use global scope.");
      const [local, shared] = await Promise.all([
        project?.store.search(terms) ?? [],
        args.scope === "project" ? [] : global.search(terms),
      ]);
      const matches = [
        ...local.map(match => ({ ...match, scope: "project" })),
        ...shared.map(match => ({ ...match, scope: "global" })),
      ].sort((a, b) => b.score - a.score).slice(0, args.limit ?? 10)
        .map(({ slug, scope, snippet, updated, summary }) => ({ scope, topic: slug, updated, summary, snippet }));
      let text: string;
      if (matches.length) {
        text = JSON.stringify(matches, null, 2);
      } else if (project) {
        const searched = args.scope === "project" ? "project only" : "global and project";
        text = `No matching topics. Searched ${searched} (project ID: ${project.id}; cwd: ${ctx.cwd}).\n`
          + "To search another repository's project memory, start Pi from the target repository directory.";
      } else {
        const reason = args.scope === "global" ? "" : " (the current directory is not bound to a project)";
        text = `No matching topics. Searched global only${reason}.`;
      }
      return { ...reply(text), details: { matches } };
    },
  });
}
