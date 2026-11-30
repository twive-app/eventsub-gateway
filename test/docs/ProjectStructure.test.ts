import fs from "node:fs";
import path from "node:path";
import {describe, expect, test} from "bun:test";

const skillFile: string = ".claude/skills/project-structure/SKILL.md";

/** Every file of the src/ tree in the skill, e.g. "src/core/bean/BeanManager.ts". */
function documentedFiles(): string[] {
    const skill: string = fs.readFileSync(skillFile, "utf8");
    const tree: string | undefined = skill.split("```").find((block: string): boolean => block.startsWith("\nsrc/\n"));
    if (!tree) throw new Error(`${skillFile} has no src/ tree`);

    const files: string[] = [];
    const folders: string[] = [];
    for (const line of tree.split("\n").slice(2)) {
        // The next root (test/) ends the src/ tree.
        if (/^[a-z]/.test(line)) break;
        // "│   ├── bean/BeanManager.ts   the container …" – every level of the tree is four characters wide.
        const match: RegExpMatchArray | null = /^([│ ]*)[├└]── (\S+)/.exec(line);
        if (!match) continue;

        const depth: number = match[1].length / 4;
        const name: string = match[2];
        folders.length = depth;
        if (name.endsWith("/")) folders.push(name.slice(0, -1));
        else files.push(path.posix.join("src", ...folders, name));
    }
    return files.sort();
}

/** Every file in src/, e.g. "src/core/bean/BeanManager.ts". */
function sourceFiles(): string[] {
    return fs.readdirSync("src", {recursive: true, withFileTypes: true})
        .filter((entry: fs.Dirent): boolean => entry.isFile())
        .map((entry: fs.Dirent): string => path.posix.join(entry.parentPath.split(path.sep).join("/"), entry.name))
        .sort();
}

describe("project-structure skill", (): void => {
    test("its src/ tree lists exactly the files in src/", (): void => {
        expect(documentedFiles()).toEqual(sourceFiles());
    });
});
