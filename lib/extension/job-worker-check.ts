// The worker check's fixture (specs/extension-task-api.md#worker): a TypeScript module the
// bootstrap loads through jiti, as it loads a job module, to tell whether this host can run job
// workers. The annotation makes it a module that only loads with type stripping.
export const ok: boolean = true;
