import { expect, test } from "vitest";
import {
	atPathRoot,
	childPath,
	containerFileApiPath,
	containerFileUiPath,
	fileName,
	filePathCrumbs,
	parentPath,
} from "./file-paths.ts";

test("container paths stay rooted at /work", () => {
	expect(parentPath("/work", "container")).toBe("/work");
	expect(parentPath("/work/a", "container")).toBe("/work");
	expect(parentPath("/work/a/b", "container")).toBe("/work/a");
	expect(atPathRoot("/work", "container")).toBe(true);
	expect(atPathRoot("/work/a", "container")).toBe(false);
	expect(filePathCrumbs("/work/a/b", "container")).toEqual([
		{ label: "work", path: "/work" },
		{ label: "a", path: "/work/a" },
		{ label: "b", path: "/work/a/b" },
	]);
});

test("a container project is shown and rooted at its physical /work/<hash> directory", () => {
	const root = "/work/abcd1234";
	expect(containerFileUiPath("/work", root)).toBe(root);
	expect(containerFileUiPath("/work/notes/a.txt", root)).toBe("/work/abcd1234/notes/a.txt");
	expect(containerFileApiPath(root, root)).toBe("/work");
	expect(containerFileApiPath("/work/abcd1234/notes/a.txt", root)).toBe("/work/notes/a.txt");
	expect(parentPath("/work/abcd1234/notes", "container", root)).toBe(root);
	expect(parentPath(root, "container", root)).toBe(root);
	expect(atPathRoot(root, "container", root)).toBe(true);
	expect(atPathRoot("/work/abcd1234/notes", "container", root)).toBe(false);
	expect(filePathCrumbs("/work/abcd1234/notes/a.txt", "container", root)).toEqual([
		{ label: "work", path: root },
		{ label: "abcd1234", path: root },
		{ label: "notes", path: "/work/abcd1234/notes" },
		{ label: "a.txt", path: "/work/abcd1234/notes/a.txt" },
	]);
});

test("local paths navigate above the project directory up to the filesystem root", () => {
	expect(parentPath("/Users/operator/project", "local")).toBe("/Users/operator");
	expect(parentPath("/Users", "local")).toBe("/");
	expect(parentPath("/", "local")).toBe("/");
	expect(atPathRoot("/", "local")).toBe(true);
	expect(atPathRoot("/Users/operator", "local")).toBe(false);
	expect(filePathCrumbs("/Users/operator/project", "local")).toEqual([
		{ label: "/", path: "/" },
		{ label: "Users", path: "/Users" },
		{ label: "operator", path: "/Users/operator" },
		{ label: "project", path: "/Users/operator/project" },
	]);
	expect(childPath("/Users/operator/project", "notes.txt")).toBe("/Users/operator/project/notes.txt");
	expect(fileName("/Users/operator/project/notes.txt")).toBe("notes.txt");
});

test("Windows drive and UNC paths keep their separators and roots", () => {
	expect(parentPath("C:\\Users\\operator\\project", "local")).toBe("C:\\Users\\operator");
	expect(parentPath("C:\\Users", "local")).toBe("C:\\");
	expect(parentPath("C:\\", "local")).toBe("C:\\");
	expect(atPathRoot("C:\\", "local")).toBe(true);
	expect(filePathCrumbs("C:\\Users\\operator", "local")).toEqual([
		{ label: "C:\\", path: "C:\\" },
		{ label: "Users", path: "C:\\Users" },
		{ label: "operator", path: "C:\\Users\\operator" },
	]);
	expect(childPath("C:\\", "notes.txt")).toBe("C:\\notes.txt");
	expect(childPath("C:\\Users\\operator", "notes.txt")).toBe("C:\\Users\\operator\\notes.txt");
	expect(fileName("C:\\Users\\operator\\notes.txt")).toBe("notes.txt");
	expect(parentPath("\\\\server\\share\\dir", "local")).toBe("\\\\server\\share");
	expect(atPathRoot("\\\\server\\share", "local")).toBe(true);
	expect(filePathCrumbs("\\\\server\\share\\dir", "local")).toEqual([
		{ label: "\\\\server\\share", path: "\\\\server\\share" },
		{ label: "dir", path: "\\\\server\\share\\dir" },
	]);
});
