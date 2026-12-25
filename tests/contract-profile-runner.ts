import path from "node:path";
import type { File, Suite, Task } from "@vitest/runner";
import { VitestTestRunner } from "vitest/runners";
import catalogue from "./contract-profiles.json";

type Entry = { test: string; count?: number; optional?: boolean };
const cases = catalogue.archivedCases as Record<string, Entry[]>;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flat = (s: string) => s.split(" > ").join(" ");
// Apply the public, exact-title contract profile at collection, before ANY result exists.
// Mixed files keep every new/unlisted case in current CI. Explicit developer -t
// patterns narrow the same profile; they cannot re-enable a retired authority path.
export default class ContractProfileRunner extends VitestTestRunner {
  private readonly userPattern: RegExp | undefined;
  constructor(config: ConstructorParameters<typeof VitestTestRunner>[0]) {
    super(config);
    this.userPattern = config.testNamePattern ? new RegExp(config.testNamePattern) : undefined;
  }
  private fileKey(file: File) { return path.relative(this.config.root, file.filepath).split(path.sep).join("/"); }
  onCollectStart(file: File) {
    super.onCollectStart(file);
    const entries = cases[this.fileKey(file)] ?? [];
    if (!entries.length) { this.config.testNamePattern = this.userPattern; return; }
    const archive = entries.map(e => esc(flat(e.test))).join("|");
    const historic = this.config.env?.ARGUS_CI_PROFILE === "historical";
    const choice = (historic ? "(?=" : "(?!") + "(?:" + archive + ")$)";
    const user = this.userPattern ? "(?=[\\s\\S]*?(?:" + this.userPattern.source + "))" : "";
    this.config.testNamePattern = new RegExp("^" + choice + user + "[\\s\\S]*$", this.userPattern?.flags.replace(/[gy]/g, ""));
  }
  onCollected(files: File[]) {
    for (const f of files) {
      const file = this.fileKey(f), entries = cases[file] ?? [];
      if (!entries.length || f.result?.state === "fail") continue;
      const found = new Map<string, number>();
      const names = new Map<string, string>();
      const visit = (t: Task, parents: string[]) => {
        const parts = [...parents, t.name], label = parts.join(" > ");
        if (t.type === "suite") { (t as Suite).tasks.forEach(child => visit(child, parts)); return; }
        found.set(label, (found.get(label) ?? 0) + 1);
        const normalized = this.userPattern?.ignoreCase ? flat(label).toLowerCase() : flat(label);
        if (names.has(normalized) && names.get(normalized) !== label)
          throw new Error("Ambiguous contract title in " + file + ": " + label);
        names.set(normalized, label);
      };
      f.tasks.forEach(t => visit(t, []));
      for (const e of entries) {
        const count = found.get(e.test) ?? 0;
        if (count !== (e.count ?? 1) && !(e.optional && count === 0))
          throw new Error("Historical contract inventory changed in " + file + ": " + e.test + " (found " + count + "). Review its current replacement; never hide a new case.");
      }
    }
  }
}
