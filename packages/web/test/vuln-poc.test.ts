/**
 * The pure half of running a POC: which command a run really executes, where the
 * script goes, and what the timeline says afterwards.
 *
 * The stored command is the agent's text, and it names the script the way the
 * agent happened to. What is pinned here is that every readable way of naming it
 * ends up at the copy the run wrote, that a look-alike is left alone, and that the
 * timeline entry reports the exit code without reading a verdict into it.
 */
import { expect, test } from "vitest";
import { effectivePocCommand, pocRunDuration, pocRunElapsed, pocScriptPath } from "../src/poc-run-shared.ts";
import { pocRunNoteText } from "../src/vuln-poc.ts";

const COPY = "/work/.sentinel/poc/SHOP-0007/poc_export.py";
const rewrite = (command: string) => effectivePocCommand(command, COPY, "poc_export.py");

test("every plain way of naming the script points at the copy the run wrote", () => {
	expect(rewrite("python3 poc_export.py")).toBe(`python3 ${COPY}`);
	expect(rewrite("python3 /work/poc_export.py")).toBe(`python3 ${COPY}`);
	expect(rewrite("python3 ./poc_export.py")).toBe(`python3 ${COPY}`);
	expect(rewrite("bash tools/poc_export.py --fast")).toBe(`bash ${COPY} --fast`);
	expect(rewrite("cd /work && python3 poc_export.py -u https://shop.example.com")).toBe(
		`cd /work && python3 ${COPY} -u https://shop.example.com`,
	);
	// The folder before the name goes too: it is replaced whole, not appended to.
	expect(rewrite("/work/poc_export.py")).toBe(COPY);
	// Twice in one command, quoted, and as an argument.
	expect(rewrite(`python3 "poc_export.py" | tee poc_export.py.log`)).toBe(`python3 "${COPY}" | tee poc_export.py.log`);
});

test("a look-alike is left exactly as it was", () => {
	for (const command of [
		"python3 my_poc_export.py",
		"python3 poc_export.py.bak",
		"python3 tools_poc_export.py",
		'python3 "$TOOLS/poc_export.py"',
		"python3 poc_exportxpy",
	]) {
		expect(rewrite(command), command).toBe(command);
	}
	// A dot in the name is a dot, not any character.
	expect(rewrite("python3 poc_exportXpy")).toBe("python3 poc_exportXpy");
	// A command that never names the file runs as it is.
	expect(rewrite("nuclei -t exposures -u https://shop.example.com")).toBe(
		"nuclei -t exposures -u https://shop.example.com",
	);
});

test("the script goes to the record's own folder, and nothing can take it out of there", () => {
	expect(pocScriptPath("SHOP-0007", "poc_export.py")).toBe(COPY);
	// A project named in Chinese keeps its name: the label is the folder's name.
	expect(pocScriptPath("商城-0012", "poc.sh")).toBe("/work/.sentinel/poc/商城-0012/poc.sh");
	// A stored label that was not what the schema allows cannot climb out.
	expect(pocScriptPath("../../etc", "x.sh")).toBe("/work/.sentinel/poc/______etc/x.sh");
	expect(pocScriptPath("", "poc.py")).toBe("/work/.sentinel/poc/vuln/poc.py");
});

test("the timeline entry reports how the script ended, and nothing more", () => {
	expect(pocRunNoteText({ code: 0, durationMs: 3200, stopped: false })).toBe("运行 POC：退出码 0，用时 3.2 s");
	// The exit code is stated as it was: a script may exit 1 after printing its proof.
	expect(pocRunNoteText({ code: 1, durationMs: 400, stopped: false })).toBe("运行 POC：退出码 1，用时 0.4 s");
	expect(pocRunNoteText({ code: null, durationMs: 1500, stopped: true })).toBe("运行 POC：已停止，用时 1.5 s");
	expect(pocRunNoteText({ code: null, durationMs: 1500, stopped: false })).toBe(
		"运行 POC：没有拿到退出码，用时 1.5 s",
	);
});

test("a duration is seconds to a decimal, and minutes and seconds past a minute", () => {
	expect(pocRunDuration(0)).toBe("0.0 s");
	expect(pocRunDuration(59_940)).toBe("59.9 s");
	expect(pocRunDuration(60_000)).toBe("1 m 00 s");
	expect(pocRunDuration(125_400)).toBe("2 m 05 s");
	// While it runs it is a clock, so that a long run does not read as a large number of seconds.
	expect(pocRunElapsed(0)).toBe("0:00");
	expect(pocRunElapsed(3200)).toBe("0:03");
	expect(pocRunElapsed(760_400)).toBe("12:40");
});
