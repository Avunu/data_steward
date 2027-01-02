// Copyright (c) 2026, Avunu LLC and contributors
// For license information, please see license.txt

// What the editable side panel (data_steward/public/js/side_panel.js) does with edits made while a
// save runs, and what it offers other apps' scripts. The file is the real one; Frappe's panel,
// layout and controls, and jQuery, are small stand-ins with only what it uses.
import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

import { Window } from "happy-dom";

type Doc = Record<string, unknown>;
interface Preview {
	doc: Doc;
	permlevels: number[];
	write_permlevels: number[];
}

const page = new Window();
const { document } = page;
type Element = InstanceType<typeof page.HTMLElement>;
type Input = InstanceType<typeof page.HTMLInputElement>;
type Source = string | Element | typeof document;

/** What was triggered on the document, by event name. */
const announced: [string, ...unknown[]][] = [];

/** The part of jQuery the panel uses, for one element. */
class Query {
	0: Element;
	constructor(from: Source) {
		const template = document.createElement("template");
		if (typeof from === "string") template.innerHTML = from;
		this[0] = (typeof from === "string" ? template.content.firstElementChild : from) as Element;
	}
	appendTo(parent: Query) {
		parent[0].append(this[0]);
		return this;
	}
	prependTo(parent: Query) {
		parent[0].prepend(this[0]);
		return this;
	}
	insertAfter(before: Query) {
		before[0].after(this[0]);
		return this;
	}
	append(child: Query) {
		this[0].append(child[0]);
		return this;
	}
	/** An element of its own where there is none, as jQuery's empty result takes every call too. */
	find(selector: string) {
		return new Query((this[0].querySelector(selector) as Element | null) ?? "<i></i>");
	}
	empty() {
		this[0].replaceChildren();
		return this;
	}
	text(text: string) {
		this[0].textContent = text;
		return this;
	}
	addClass(name: string) {
		return this.toggleClass(name, true);
	}
	removeClass(name: string) {
		return this.toggleClass(name, false);
	}
	toggleClass(name: string, on: boolean) {
		this[0].classList.toggle(name, on);
		return this;
	}
	hasClass(name: string) {
		return this[0].classList.contains(name);
	}
	on(event: string, handler: () => void) {
		this[0].addEventListener(event, handler);
		return this;
	}
	trigger(event: string, args: unknown[]) {
		announced.push([event, ...args]);
		return this;
	}
}

/** A field that, like Frappe's Data, writes its text into the document when the typing pauses. */
class Control {
	static trigger_change_on_input_event = true;
	doc: Doc = {};
	$wrapper = new Query("<div><input></div>");
	input = this.$wrapper.find("input")[0] as Input;
	df: { fieldname: string; fieldtype: string };
	constructor(df: { fieldname: string; fieldtype: string }) {
		this.df = df;
	}
	refresh() {
		this.input.value = String(this.doc[this.df.fieldname] ?? "");
	}
	get_value() {
		return this.input.value;
	}
	set_model_value(value: unknown) {
		this.doc[this.df.fieldname] = value;
		this.refresh();
	}
}

/** Frappe's Link: what is typed in it is a search, until one of the records found is chosen. */
class LinkControl extends Control {
	static override trigger_change_on_input_event = false;
}
class DynamicLinkControl extends LinkControl {}

const FIELDS = [
	{ fieldname: "first_name", fieldtype: "Data" },
	{ fieldname: "nickname", fieldtype: "Data" },
	{ fieldname: "company", fieldtype: "Link" },
];

class Layout {
	doc: Doc = {};
	fields_list: Control[] = [];
	fields_dict: Record<string, Control> = {};
	constructor(options: { parent: Query }) {
		for (const df of FIELDS) {
			const control = df.fieldtype === "Link" ? new LinkControl(df) : new Control(df);
			control.$wrapper.appendTo(options.parent);
			this.fields_list.push(control);
			this.fields_dict[df.fieldname] = control;
		}
	}
	make() {}
	refresh_dependency() {}
	refresh(doc: Doc) {
		for (const control of this.fields_list) {
			control.doc = doc;
			control.refresh();
		}
	}
}

/** Frappe's panel, open on a document. side_panel.js adds the rest to its prototype. */
class SidePanel {
	declare render_doc: (doctype: string, preview: Preview) => void;
	declare save_changes: () => Promise<void>;
	declare reload_doc: () => Promise<void>;
	declare editor: { layout: Layout; get_changes(): Doc };
	$panel = new Query('<div><div class="side-panel-actions"></div><i class="side-panel-indicator"></i></div>');
	$body = new Query("<div></div>").appendTo(this.$panel);
	previews: Record<string, Preview> = {};
	current = { doctype: "Contact", docname: "C1" };
	constructor() {
		this.make_buttons();
	}
	make_buttons() {}
	open() {}
	back() {}
	close() {}
	is_open() {
		return true;
	}
	prepare_grids() {}
	make_rows_openable() {}
	show_preview(doctype: string, _name: string, preview: Preview) {
		this.render_doc(doctype, preview);
	}
}

const preview = (over: Doc = {}): Preview => ({
	doc: {
		doctype: "Contact",
		name: "C1",
		modified: "v1",
		first_name: "Pat",
		nickname: null,
		company: "Lee",
		...over,
	},
	permlevels: [0],
	write_permlevels: [0],
});

let panel: SidePanel;
let answer: (saved: Preview) => void;
/** What the server has, for a reload. */
let stored: Preview | Promise<Preview>;
let sent: { values: Doc; modified: string }[];
const control = (fieldname: string) => {
	const found = panel.editor.layout.fields_dict[fieldname];
	assert.ok(found);
	return found;
};

/** Text in a field that is not in the document yet. */
function type(fieldname: string, value: string) {
	const { input } = control(fieldname);
	input.value = value;
	input.dispatchEvent(new page.Event("input", { bubbles: true }));
}
/** The same, once the typing has paused. */
function edit(fieldname: string, value: string) {
	type(fieldname, value);
	control(fieldname).set_model_value(value);
}

/** Saves; `meanwhile` runs when the server has the values, before it answers. */
async function saving(meanwhile: () => void, answered: Preview) {
	const called = new Promise<void>((resolve) => (on_save = resolve));
	const saved = panel.save_changes();
	await called;
	meanwhile();
	answer(answered);
	await saved;
	return sent.at(-1);
}
let on_save = () => {};

/** Opens another document in the panel. */
function open_other() {
	panel.current = { doctype: "Contact", docname: "C2" };
	panel.show_preview("Contact", "C2", preview({ name: "C2", first_name: "Kim" }));
}

const call = (method: string, args: { values: Doc; modified: string }) => {
	if (method === "data_steward.side_panel.save") {
		sent.push(args);
		on_save();
		return new Promise<Preview>((resolve) => (answer = resolve));
	}
	return Promise.resolve(method === "frappe.desk.doc_preview.get_preview" ? stored : []);
};

Object.assign(globalThis, {
	window: page,
	document,
	HTMLElement: page.HTMLElement,
	addEventListener: page.addEventListener.bind(page),
	$: (from: Source) => new Query(from),
	__: (text: string) => text,
	cint: (value: unknown) => Math.trunc(Number(value) || 0),
	frappe: {
		after_ajax: async () => {},
		get_meta: () => ({ fields: FIELDS }),
		perm: { get_field_display_status: () => "Write" },
		show_alert: () => {},
		ui: {
			SidePanel,
			badge: () => new Query("<i></i>"),
			button: () => new Query('<button><i class="es-button__label"></i></button>'),
			form: {
				Control,
				ControlDynamicLink: DynamicLinkControl,
				Layout,
				make_control: () => ({ set_value: () => {} }),
			},
		},
		workflow: { get_state_fieldname: () => null },
		xcall: call,
	},
});
// A desk script, not part of this program: it reads its globals when it loads.
await import(new URL("../../data_steward/public/js/side_panel.js", import.meta.url).href);

beforeEach(() => {
	sent = [];
	announced.length = 0;
	stored = preview();
	panel = new SidePanel();
	panel.show_preview("Contact", "C1", preview());
});

describe("a save in the side panel", () => {
	it("shows the server's answer, with nothing left to save", async () => {
		edit("first_name", "Sam");
		const request = await saving(() => {}, preview({ first_name: "Samuel", modified: "v2" }));
		assert.deepEqual([request?.values, request?.modified], [{ first_name: "Sam" }, "v1"]);
		assert.equal(control("first_name").input.value, "Samuel");
		assert.deepEqual(panel.editor.get_changes(), {});
	});

	it("keeps what was changed meanwhile, for the next one", async () => {
		edit("first_name", "Sam");
		await saving(() => edit("nickname", "Sammy"), preview({ first_name: "Sam", modified: "v2" }));
		assert.equal(control("nickname").input.value, "Sammy");
		assert.deepEqual(panel.editor.get_changes(), { nickname: "Sammy" });

		const saved = preview({ first_name: "Sam", nickname: "Sammy", modified: "v3" });
		const request = await saving(() => {}, saved);
		assert.deepEqual([request?.values, request?.modified], [{ nickname: "Sammy" }, "v2"]);
		assert.deepEqual(panel.editor.get_changes(), {});
	});

	it("keeps the later value of a field that was sent, even the one it had before", async () => {
		edit("first_name", "Sam");
		await saving(() => edit("first_name", "Pat"), preview({ first_name: "Sam", modified: "v2" }));
		assert.equal(control("first_name").input.value, "Pat");
		assert.deepEqual(panel.editor.get_changes(), { first_name: "Pat" });
	});

	it("keeps text that is still being typed when the answer comes", async () => {
		edit("first_name", "Sam");
		await saving(() => type("nickname", "Samm"), preview({ first_name: "Sam", modified: "v2" }));
		assert.equal(control("nickname").input.value, "Samm");
		assert.deepEqual(panel.editor.get_changes(), { nickname: "Samm" });
	});

	it("does not take a search in a link field for a change", async () => {
		edit("first_name", "Sam");
		await saving(() => type("company", "Fo"), preview({ first_name: "Sam", modified: "v2" }));
		assert.equal(control("company").input.value, "Lee");
		assert.deepEqual(panel.editor.get_changes(), {});
	});

	it("does not carry those changes over to another document", async () => {
		edit("first_name", "Sam");
		await saving(() => edit("nickname", "Sammy"), preview({ first_name: "Sam", modified: "v2" }));
		open_other();
		assert.equal(control("nickname").input.value, "");
		assert.deepEqual(panel.editor.get_changes(), {});
	});

	it("does not carry them over either when the answer could not be shown", async () => {
		edit("first_name", "Sam");
		mock.method(
			panel,
			"show_preview",
			() => {
				throw new Error("a wrapper of the panel failed");
			},
			{ times: 1 },
		);
		await saving(() => edit("nickname", "Sammy"), preview({ first_name: "Sam", modified: "v2" }));
		assert.equal(announced.length, 1, "it is saved all the same");
		open_other();
		assert.equal(control("nickname").input.value, "");
		assert.deepEqual(panel.editor.get_changes(), {});
	});

	it("tells the page which document it saved", async () => {
		edit("first_name", "Sam");
		await saving(() => {}, preview({ first_name: "Sam", modified: "v2" }));
		assert.deepEqual(announced, [["data_steward:saved", { doctype: "Contact", name: "C1" }]]);
	});

	it("neither sends nor announces anything without a change", async () => {
		await panel.save_changes();
		assert.deepEqual([sent, announced], [[], []]);
	});
});

describe("a reload of the side panel", () => {
	it("shows the document as it is now", async () => {
		stored = preview({ first_name: "Alex", modified: "v2" });
		await panel.reload_doc();
		assert.equal(control("first_name").input.value, "Alex");
		assert.deepEqual(panel.editor.get_changes(), {});
	});

	it("does not put the old document back over one saved since", async () => {
		edit("first_name", "Sam");
		let arrive = (_old: Preview) => {};
		stored = new Promise<Preview>((resolve) => (arrive = resolve));
		const reloaded = panel.reload_doc();
		const saved = preview({ first_name: "Sam", modified: "v2" });
		await saving(() => {}, saved);
		arrive(preview());
		await reloaded;
		assert.equal(control("first_name").input.value, "Sam");
		assert.equal(panel.previews["Contact/C1"], saved);
	});

	it("leaves unsaved changes alone", async () => {
		edit("nickname", "Sammy");
		stored = preview({ first_name: "Alex", modified: "v2" });
		await panel.reload_doc();
		assert.equal(control("first_name").input.value, "Pat");
		assert.deepEqual(panel.editor.get_changes(), { nickname: "Sammy" });
	});
});
