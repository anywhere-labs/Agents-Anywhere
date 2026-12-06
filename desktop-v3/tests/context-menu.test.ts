import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDefaultContextMenuSpec,
  isSafeExternalHttpUrl,
  isValidMenuIconName,
  sanitizeNativeContextMenuItems,
} from "../src/main/context-menu-utils.js";
import { MENU_ICON_NAMES, MENU_ICON_PNGS } from "../src/main/menu-icons-data.js";

const trEn = (_zh: string, en: string) => en;

test("sanitizeNativeContextMenuItems strips dangling/duplicate separators, invalid entries, and unsafe roles", () => {
  const result = sanitizeNativeContextMenuItems([
    { type: "separator" },
    { id: "pin", label: "Pin" },
    { type: "separator" },
    { type: "separator" },
    { id: "", label: "Missing id" },
    { id: "empty-label", label: "   " },
    { id: "copy", label: "Copy", role: "copy" },
    { id: "evil", label: "Quit App", role: "quit" },
    {
      id: "sub",
      label: "More",
      submenu: [{ type: "separator" }, { id: "sub-1", label: "Action" }, { type: "separator" }],
    },
    {
      id: "empty-sub",
      label: "Empty Submenu",
      submenu: [{ type: "separator" }],
    },
    { type: "separator" },
  ]);

  assert.deepEqual(result, [
    { id: "pin", label: "Pin", enabled: true },
    { type: "separator" },
    { id: "copy", label: "Copy", enabled: true, role: "copy" },
    { id: "evil", label: "Quit App", enabled: true },
    {
      id: "sub",
      label: "More",
      enabled: true,
      submenu: [{ id: "sub-1", label: "Action", enabled: true }],
    },
  ]);
});

test("sanitizeNativeContextMenuItems enforces depth limits and returns empty array for non-arrays", () => {
  assert.deepEqual(sanitizeNativeContextMenuItems(null), []);
  assert.deepEqual(sanitizeNativeContextMenuItems("bad"), []);

  const deep = sanitizeNativeContextMenuItems([
    {
      id: "l0",
      label: "L0",
      submenu: [
        {
          id: "l1",
          label: "L1",
          submenu: [
            {
              id: "l2",
              label: "L2",
              submenu: [
                {
                  id: "l3",
                  label: "L3",
                  submenu: [{ id: "l4", label: "Too Deep" }],
                },
              ],
            },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(deep, []);
});

test("isSafeExternalHttpUrl permits only http/https URLs", () => {
  assert.equal(isSafeExternalHttpUrl("https://example.com/path"), true);
  assert.equal(isSafeExternalHttpUrl("http://127.0.0.1:3000"), true);
  assert.equal(isSafeExternalHttpUrl("app://aa/sessions/1/2"), false);
  assert.equal(isSafeExternalHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalHttpUrl("file:///etc/passwd"), false);
  assert.equal(isSafeExternalHttpUrl(""), false);
});

test("buildDefaultContextMenuSpec builds complete native editable menu with Undo/Redo/Spellcheck", () => {
  const specs = buildDefaultContextMenuSpec(
    {
      x: 10,
      y: 20,
      isEditable: true,
      selectionText: "helo",
      linkURL: "",
      mediaType: "none",
      srcURL: "",
      dictionarySuggestions: ["hello", "help"],
      editFlags: {
        canUndo: true,
        canRedo: false,
        canCut: true,
        canCopy: true,
        canPaste: true,
        canSelectAll: true,
      },
    },
    { tr: trEn },
  );

  assert.deepEqual(
    specs.map((s) => (s.type === "role" ? `role:${s.role}:${s.enabled}` : s.type === "replaceMisspelling" ? `spell:${s.suggestion}` : s.type)),
    [
      "spell:hello",
      "spell:help",
      "separator",
      "role:undo:true",
      "role:redo:false",
      "separator",
      "role:cut:true",
      "role:copy:true",
      "role:paste:true",
      "role:pasteAndMatchStyle:true",
      "separator",
      "role:selectAll:true",
    ],
  );
});

test("buildDefaultContextMenuSpec handles external links, images, selection, and ignores internal app:// links", () => {
  const internalLink = buildDefaultContextMenuSpec(
    {
      x: 5,
      y: 5,
      isEditable: false,
      selectionText: "",
      linkURL: "app://aa/sessions/dev/sess",
      mediaType: "none",
      srcURL: "",
      editFlags: {},
    },
    { tr: trEn },
  );
  assert.deepEqual(internalLink, []);

  const externalWithSelection = buildDefaultContextMenuSpec(
    {
      x: 12,
      y: 24,
      isEditable: false,
      selectionText: "selected text",
      linkURL: "https://docs.example.com",
      mediaType: "image",
      srcURL: "https://cdn.example.com/a.png",
      editFlags: {},
    },
    { tr: trEn },
  );
  assert.deepEqual(
    externalWithSelection.map((s) => s.type),
    [
      "openExternal",
      "copyText",
      "separator",
      "copyImageAt",
      "copyText",
      "openExternal",
      "separator",
      "role",
    ],
  );
});

test("sanitizeNativeContextMenuItems validates Lucide menu icons and generated PNGs have valid PNG signatures", () => {
  const sanitized = sanitizeNativeContextMenuItems([
    { id: "pin", label: "Pin", icon: "pin" },
    { id: "del", label: "Delete", icon: "trash", destructive: true },
    { id: "bad", label: "Bad Icon", icon: "../../etc/passwd" },
  ]);
  assert.deepEqual(sanitized, [
    { id: "pin", label: "Pin", icon: "pin", enabled: true },
    { id: "del", label: "Delete", icon: "trash", destructive: true, enabled: true },
    { id: "bad", label: "Bad Icon", enabled: true },
  ]);

  assert.equal(isValidMenuIconName("pin"), true);
  assert.equal(isValidMenuIconName("nonexistent"), false);

  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const name of MENU_ICON_NAMES) {
    const pair = MENU_ICON_PNGS[name];
    assert.ok(Buffer.from(pair.x1, "base64").subarray(0, 8).equals(PNG_SIG), `${name} @1x must be valid PNG`);
    assert.ok(Buffer.from(pair.x2, "base64").subarray(0, 8).equals(PNG_SIG), `${name} @2x must be valid PNG`);
  }
});
