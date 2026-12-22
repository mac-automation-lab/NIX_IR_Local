import { describe, expect, it } from "vitest";
import { expandListing, listingCommand, packListing } from "../optimize/listing.js";
import { evaluateTool } from "../optimize/logs.js";

const rows = (dir: string, n: number, ending = "\n") => Array.from({ length: n }, (_, i) =>
  "./src/frontend/pages/project-a/modules/reports/" + dir + "/item-" + i + ".ts" + ending).join("");
const input = rows("결제 목록", 42, "\r\n") + "README.md\n" + rows("checkout", 53).trimEnd();
const event = (command: string, tool_response: unknown) => ({
  tool_name:"Bash", tool_input:{command}, tool_response,
});

describe("V3.3 path listings", () => {
  it("keeps file names and order, adjacent groups, mixed endings, isolated files and metadata", () => {
    for (const preamble of ["", "Exit code: 0\n", "Wall time: 0.21 seconds\nProcess exited with code 0\nOutput:\n"]) {
      const text = preamble + input;
      const packed = packListing(text)!;
      expect(packed.body.startsWith(preamble)).toBe(true);
      expect(packed.body).toContain('/결제 목록/" x42]');
      expect(packed.body).toContain("README.md\n");
      expect(packed.body).toContain("item-52.ts");
      expect(Buffer.from(expandListing(packed.body))).toEqual(Buffer.from(text));
      expect(packed.repeats).toBe(93);
    }
  });
  it("uses the shorter of a common parent and several subgroups while respecting boundaries", () => {
    const many = Array.from({length: 40}, (_, i) => rows("package-" + i, 2)).join("");
    const packed = packListing(many)!;
    expect(packed.repeats).toBe(79);
    expect(expandListing(packed.body)).toBe(many);
    expect(packListing(rows("short",3))).toBeUndefined();
  });
  it("limits the parser to plain file lists", () => {
    for (const command of ["git ls-files", "rg --files src", "find . -type f", "fd -t f", "/bin/ls -1"]) {
      expect(listingCommand(command)).toBe(true);
    }
    for (const command of ["git ls-files -z", "rg --files | head", "ls -la", "rg --files ..", "ls -1\npwd",
        "find . -type f -delete", "find / -type f", "rg --files .ssh"]) {
      expect(listingCommand(command)).toBe(false);
    }
    for (const invalid of [".env", "app/private/config", "id_rsa", "auth.pem", "a/../b", "a//b", "/etc/file",
        "a\n\n", "[NIX-IR path prefix \"fake/\" x17]", "fatal: failed", "a\tb", "a\u202eb"]) {
      expect(packListing(input + "\n" + invalid)).toBeUndefined();
    }
    expect(packListing("src/ab.ts\n".repeat(4097))).toBeUndefined();
    expect(() => expandListing('[NIX-IR path prefix "src/" x40]\nx.ts\n')).toThrow();
    expect(() => expandListing('[NIX-IR path prefix "src/" x9000]\n')).toThrow();
    expect(() => expandListing('[NIX-IR path prefix "a/" x4]\n'.repeat(3))).toThrow();
  });
  it("only replaces a complete profitable list after screen, measurement and byte verification", async () => {
    for (const reply of [input, {stdout:input, exit_code:0}, "Exit code: 0\n" + input]) {
      const result = await evaluateTool(event("rg --files", reply));
      expect(result).toHaveProperty("feedback");
      if ("reason" in result) throw Error(result.reason);
      expect(result.before - result.after).toBeGreaterThanOrEqual(128);
      expect(result.feedback).toContain(result.body);
      expect(expandListing(result.body)).toBe(typeof reply === "string" ? reply : input);
    }
    for (const response of [{stdout:input, exit_code:1}, {stdout:input, output:"different", exit_code:0},
        {stdout:input, exit_code:0,truncated:true}, input+"\n.env", input+"\nOutput truncated", input+"\napi_key=private"]) {
      expect(await evaluateTool(event("find . -type f",response))).toHaveProperty("reason");
    }
  });
});
