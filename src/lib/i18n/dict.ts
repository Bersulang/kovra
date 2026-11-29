// The shape of an English dictionary file (src/lib/i18n.ts): the Chinese text → its English, or a function of the
// placeholders when the English depends on them (plurals, word order).
export type Vars = Record<string, unknown>;
export type Dict = Record<string, string | ((v: Vars) => string)>;

/** `1 commit`, `3 commits` */
export const plural = (n: unknown, one: string, many = `${one}s`): string => `${n} ${Number(n) === 1 ? one : many}`;
