import fs from "node:fs";
import {describe, expect, test} from "bun:test";
import {
    GatewayCloseCode,
    GatewayDispatchEvent,
    GatewayOpCode,
    GatewayProtocol,
} from "@gateway/GatewayProtocol.ts";

const gatewayDocs: string = fs.readFileSync("docs/GATEWAY.md", "utf8");

/** The cells of every row of the `index`-th table below a heading (the header and separator rows left out). */
function tableRows(heading: string, index: number = 0): string[][] {
    const start: number = gatewayDocs.indexOf(`\n${heading}\n`);
    if (start === -1) throw new Error(`docs/GATEWAY.md has no heading "${heading}"`);

    const level: string = heading.split(" ")[0];
    const rest: string = gatewayDocs.slice(start + heading.length + 2);
    const end: number = rest.search(new RegExp(`\\n${level} `));
    // Consecutive lines that start with "|" form one table.
    const tables: string[][] = [];
    let previousIsRow: boolean = false;
    for (const line of (end === -1 ? rest : rest.slice(0, end)).split("\n")) {
        const isRow: boolean = line.startsWith("|");
        if (isRow && !previousIsRow) tables.push([]);
        if (isRow) tables[tables.length - 1].push(line);
        previousIsRow = isRow;
    }
    if (!tables[index]) throw new Error(`"${heading}" in docs/GATEWAY.md has no table ${index + 1}`);

    return tables[index]
        .slice(2)
        .map((line: string): string[] => line.split("|").slice(1, -1).map((cell: string): string => cell.trim()));
}

/** HeartbeatAck → HEARTBEAT_ACK */
function toUpperSnake(name: string): string {
    return name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
}

describe("docs/GATEWAY.md", (): void => {
    test("the opcode table lists every GatewayOpCode with its number", (): void => {
        const documented: string[] = tableRows("## Opcodes").map((row: string[]): string => `${row[0]} ${row[1]}`);
        const opCodes: string[] = Object.entries(GatewayOpCode)
            .filter((entry: [string, string | GatewayOpCode]): boolean => typeof entry[1] === "number")
            .map((entry: [string, string | GatewayOpCode]): string => `${entry[1]} ${toUpperSnake(entry[0])}`);

        expect(documented).toEqual(opCodes);
    });

    test("the close code table lists every GatewayCloseCode", (): void => {
        const documented: number[] = tableRows("## Close codes")
            .map((row: string[]): number => Number(row[0]))
            .filter((code: number): boolean => code >= 4000);
        const closeCodes: number[] = Object.values(GatewayCloseCode)
            .filter((code: string | GatewayCloseCode): code is GatewayCloseCode => typeof code === "number");

        expect(documented).toEqual(closeCodes);
    });

    test("the gateway events are documented, unsequenced exactly for READY and RESUMED", (): void => {
        const rows: string[][] = tableRows("### DISPATCH events", 1);
        const documented: string[] = rows.map((row: string[]): string => row[0].replaceAll("`", ""));
        const unsequenced: string[] = rows
            .filter((row: string[]): boolean => row[1] === "no")
            .map((row: string[]): string => row[0].replaceAll("`", ""));

        expect(documented.sort()).toEqual(Object.values(GatewayDispatchEvent).sort());
        expect(unsequenced.sort()).toEqual([...GatewayProtocol.lifecycleEvents].sort());
    });
});
