/** How the user likes the pages to look. Chosen in the settings, kept on this computer. */
import { create } from "zustand";

export type HomeLook = "map" | "list";
export type OutLook = "flat" | "table";
const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* it is only not remembered */
  }
};
interface Looks {
  /** a copy: how its services are connected, or a list of them */
  home: HomeLook;
  /** output: lines one below the other, or a table with the details beside it */
  out: OutLook;
  setHome: (v: HomeLook) => void;
  setOut: (v: OutLook) => void;
}
export const useLooks = create<Looks>((set) => ({
  home: read("kovra.look.home") === "map" ? "map" : "list",
  out: read("kovra.look.out") === "table" ? "table" : "flat",
  setHome: (home) => (write("kovra.look.home", home), set({ home })),
  setOut: (out) => (write("kovra.look.out", out), set({ out })),
}));
