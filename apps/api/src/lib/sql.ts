/** Makes user text literal inside a Prisma `contains` filter (it becomes ILIKE, where % and _ are wildcards). */
export const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);
