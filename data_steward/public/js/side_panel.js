// Copyright (c) 2026, Avunu LLC and contributors
// For license information, please see license.txt

// Makes the desk side panel (frappe/public/js/frappe/ui/side_panel.js, Frappe 16.50+) editable.
//
// Core shows the document in a frm-less frappe.ui.form.Layout and forces every control to "Read".
// Here the same Layout takes the form's own field rules instead: frappe.perm
// .get_field_display_status (permlevel, docstatus, allow on submit, read only, set only once) and
// the workflow state's edit roles, fed with the permlevels the server says the user may write
// (data_steward.side_panel.get_preview adds them to the preview). Edits go to a copy of the
// document, and Save sends only the changed fields, with the copy's `modified`, to
// data_steward.side_panel.save.
//
// The comments under the fields are the form's own pieces too, without its footer (which needs a
// frm): the Comment control, the timeline's markup and frappe.desk.form.utils.add_comment, with
// the list from data_steward.side_panel.get_comments.
//
// Without a frm there are no form scripts: their link filters, fetches and recalculations do not
// run, and the server's validation is what checks a change. Child tables stay read-only.

/**
 * @typedef {import("frappe-types").BaseControl} BaseControl
 * @typedef {import("frappe-types").DisplayStatus} DisplayStatus
 * @typedef {import("frappe-types").DocField} DocField
 * @typedef {import("frappe-types").DocPreview} DocPreview
 * @typedef {import("frappe-types").FrappeDoc} FrappeDoc
 * @typedef {import("frappe-types").Form} Form
 * @typedef {import("frappe-types").Permission} Permission
 * @typedef {import("frappe-types").SidePanel} SidePanel
 */

/**
 * What frappe.desk.doc_preview.get_preview returns, with data_steward.side_panel's addition: the
 * permlevels the user may change.
 * @typedef {DocPreview & { write_permlevels?: number[] }} SidePanelPreview
 */

/**
 * frappe.ui.SidePanel with the members this file adds.
 * @typedef {SidePanel & {
 *   update_editing_state(): void,
 *   save_changes(): Promise<void>,
 *   reload_doc(): Promise<void>,
 *   editor?: Editor,
 *   editors?: Record<string, Editor>,
 *   $save?: JQuery<HTMLElement>,
 *   $not_saved?: JQuery<HTMLElement>,
 *   saving?: boolean,
 *   saves?: number,
 *   opened_on?: { route: string, path: string },
 *   __data_steward_editable?: boolean,
 * }} EditableSidePanel
 */

// Frappe's global (public/js/frappe/utils/common.js), which frappe-types does not declare.
/** @param {string} html */
const strip_html = (html) =>
	/** @type {(html: string) => string} */ (Reflect.get(globalThis, "strip_html"))(html);

const TABLE_FIELDTYPES = new Set(["Table", "Table MultiSelect"]);
// The form hides a read-only field without a value, except these (BaseControl.get_status).
const SHOWN_WHEN_EMPTY = new Set(["Attachment Gallery", "HTML", "Image", "Button", "Geolocation"]);
const NUMERIC_FIELDTYPES = new Set(["Int", "Float", "Currency", "Percent", "Check", "Rating", "Duration"]);

/** @param {unknown} value */
const is_empty = (value) => value === null || value === undefined || value === "";

/**
 * Whether two values of a field are the same, as the user sees them: a cleared field matches a
 * null one, and 1 matches "1".
 * @param {string | undefined} fieldtype
 * @param {unknown} a
 * @param {unknown} b
 */
function same_value(fieldtype, a, b) {
	if (fieldtype && NUMERIC_FIELDTYPES.has(fieldtype)) return flt(a) === flt(b);
	if (is_empty(a) && is_empty(b)) return true;
	return String(a) === String(b);
}

/**
 * The meta's docfields with child docfields on each table: frm-less, Grid.setup_fields() reads
 * them from df.fields (core's get_read_only_docfields, which side_panel.js keeps private).
 * @param {string} doctype
 * @returns {DocField[]}
 */
function get_docfields(doctype) {
	return (frappe.get_meta(doctype)?.fields || []).map((df) => {
		// A copy: the meta's own docfields must stay as they are.
		/** @type {DocField} */
		const clone = Object.assign({}, df, { parent: df.parent || doctype });
		if (TABLE_FIELDTYPES.has(df.fieldtype) && typeof df.options === "string" && df.options) {
			clone.fields = get_docfields(df.options);
		}
		return clone;
	});
}

/**
 * frappe.workflow.is_read_only, for a document that is not in locals.
 * @param {string} doctype
 * @param {FrappeDoc} doc
 */
function workflow_allows_edit(doctype, doc) {
	const state_field = frappe.workflow.get_state_fieldname(doctype);
	if (!state_field) return true;
	const state = doc[state_field] || frappe.workflow.get_default_state(doctype, doc.docstatus);
	if (!state) return true;
	const roles = frappe.workflow.get_document_state_roles(doctype, String(state));
	return frappe.user_roles.some((role) => roles.includes(role));
}

/**
 * A `depends_on`-style condition, or null when it cannot be judged here: a broken expression, or
 * an "fn:" one, which needs a frm. Unlike Layout.evaluate_depends_on_value it never throws.
 * @param {unknown} expression
 * @param {FrappeDoc} doc
 * @returns {boolean | null}
 */
function evaluate_condition(expression, doc) {
	if (typeof expression === "boolean") return expression;
	if (typeof expression !== "string" || expression.startsWith("fn:")) return null;
	if (expression.startsWith("eval:")) {
		try {
			return Boolean(frappe.utils.eval(expression.slice(5), { doc, parent: doc }));
		} catch {
			return null;
		}
	}
	const value = doc[expression];
	return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

/**
 * @typedef {{ name: string, owner: string, creation: string, content: string, comment_type: string }} PanelComment
 */

/**
 * The Comment control: a Text Editor with a submit callback.
 * @typedef {BaseControl & { enable(): void, disable(): void }} CommentBox
 */

/** The comments under a document's fields: a comment box and the timeline of what was said. */
class Comments {
	/** @param {Editor} editor */
	constructor(editor) {
		this.editor = editor;
		/** The document whose comments are shown, as "doctype/name"; a late response for another is dropped. */
		this.target = "";

		this.$section = $('<div class="side-panel-comments"></div>').appendTo(editor.$wrapper);
		const $box = $('<div class="comment-box"></div>').appendTo(this.$section);
		this.$items = $('<div class="new-timeline"><div class="timeline-items"></div></div>')
			.appendTo(this.$section)
			.find(".timeline-items");

		this.box = /** @type {CommentBox} */ (
			frappe.ui.form.make_control({
				parent: $box,
				render_input: true,
				only_input: true,
				enable_mentions: true,
				df: { fieldtype: "Comment", fieldname: "comment" },
				on_submit: (/** @type {string} */ comment) => this.add(comment),
			})
		);
	}

	/**
	 * @param {string} doctype
	 * @param {string} name
	 */
	load(doctype, name) {
		const target = `${doctype}/${name}`;
		if (target !== this.target) {
			this.target = target;
			this.$items.empty();
			this.box.set_value("");
		}
		return this.refresh();
	}

	async refresh() {
		const target = this.target;
		const [doctype, ...rest] = target.split("/");
		/** @type {PanelComment[]} */
		let comments = [];
		try {
			const args = { doctype, name: rest.join("/") };
			comments = await frappe.xcall("data_steward.side_panel.get_comments", args, "GET");
		} catch {
			// frappe.call has shown the server's message; the document itself is still editable.
		}
		if (target !== this.target) return;
		this.render(comments);
	}

	/** @param {PanelComment[]} comments */
	render(comments) {
		this.$items.empty();
		const newest_first = [...comments].sort(
			(a, b) => new Date(b.creation).getTime() - new Date(a.creation).getTime(),
		);
		for (const comment of newest_first) {
			const doc = { ...comment, content: frappe.dom.remove_script_and_style(comment.content) };
			const $item = $('<div class="timeline-item"></div>').attr({
				"data-doctype": "Comment",
				"data-name": comment.name,
				"data-timestamp": comment.creation,
			});
			$item.append(`<div class="timeline-badge">${frappe.utils.icon("message-circle", "sm")}</div>`);
			$('<div class="timeline-content frappe-card"></div>')
				.append(frappe.render_template("timeline_message_box", { doc }))
				.appendTo($item);
			this.$items.append($item);
		}
	}

	/** @param {string} comment */
	async add(comment) {
		if (strip_html(comment).trim() === "" && !comment.includes("img")) return;
		const [doctype, ...rest] = this.target.split("/");
		this.box.disable();
		try {
			await frappe.xcall("frappe.desk.form.utils.add_comment", {
				reference_doctype: doctype,
				reference_name: rest.join("/"),
				content: comment,
				comment_email: frappe.session.user,
				comment_by: frappe.session.user_fullname,
			});
			this.box.set_value("");
			frappe.utils.play_sound("click");
			await this.refresh();
		} catch {
			// frappe.call has shown the server's message; the comment stays in the box.
		} finally {
			this.box.enable();
		}
	}
}

/** One Layout per doctype, like the panel's own; `load` points it at a document. */
class Editor {
	/**
	 * @param {EditableSidePanel} panel
	 * @param {string} doctype
	 * @param {FrappeDoc} doc the copy to edit, so a control that writes while it renders cannot
	 * touch the cached preview
	 */
	constructor(panel, doctype, doc) {
		this.panel = panel;
		this.doctype = doctype;
		this.doc = doc;
		/** @type {SidePanelPreview | null} */
		this.preview = null;
		/** @type {Permission[]} */
		this.perm = [];
		/** Fieldnames written since the document was loaded; get_changes() keeps the ones that differ. */
		this.changed = new Set();
		/**
		 * The control with text that is not in the document yet.
		 * @type {BaseControl | null}
		 */
		this.typing = null;
		/**
		 * Values that `load` puts over the document's own, as unsaved changes.
		 * @type {Record<string, unknown>}
		 */
		this.later = {};

		this.$wrapper = $('<div class="side-panel-doc"></div>').appendTo(panel.$body);
		this.layout = new frappe.ui.form.Layout({
			parent: this.$wrapper,
			doctype,
			// Explicit fields also avoid get_doctype_fields(), which needs a frm.
			fields: get_docfields(doctype),
			doc,
			card_layout: true,
		});
		this.layout.make();
		this.setup_layout();
		for (const field of this.layout.fields_list) {
			if (field instanceof frappe.ui.form.Control) this.setup_control(field);
		}
		this.comments = new Comments(this);
	}

	setup_layout() {
		const layout = this.layout;

		// Frm-less, Layout applies mandatory_depends_on and read_only_depends_on only in a dialog.
		layout.set_dependant_property = (condition, fieldname, property) => {
			const control = layout.fields_dict[fieldname];
			const value = evaluate_condition(condition, this.doc);
			if (!(control instanceof frappe.ui.form.Control) || value === null) return;
			if (cint(control.df[property]) === Number(value)) return;
			control.df[property] = Number(value);
			control.refresh();
		};

		// Link fetches its fetch_from values through this when there is no frm (link.js).
		layout.set_value = (fieldname, value) => {
			const control = layout.fields_dict[fieldname];
			if (control instanceof frappe.ui.form.Control) control.set_value(value);
		};
	}

	/** @param {BaseControl} control */
	setup_control(control) {
		control.get_status = () => this.get_status(control);

		// Frm-less, the base set_model_value writes into control.doc, which is this.doc.
		const set_model_value = control.set_model_value.bind(control);
		control.set_model_value = (value) => {
			const done = set_model_value(value);
			this.changed.add(control.df.fieldname);
			if (this.typing === control) this.typing = null;
			this.layout.refresh_dependency();
			this.panel.update_editing_state();
			return done;
		};

		// Frappe writes text into the document when the typing pauses, and a number when its field is
		// left. get_changes() takes them from the control until then. The other fields wait for a whole
		// value, and what is in them before is none: half a date, a Link's search.
		if (
			Reflect.get(control.constructor, "trigger_change_on_input_event") ||
			NUMERIC_FIELDTYPES.has(control.df.fieldtype)
		) {
			control.$wrapper.on("input", () => {
				this.typing = control;
			});
		}

		if (control.df.fieldtype === "Link" || control.df.fieldtype === "Dynamic Link") {
			// Link refreshes the fetched fields through this.frm, which is not there; the layout's
			// set_value has set them through their own controls already.
			control.after_set_value = () => {};
		}
		if (control instanceof frappe.ui.form.ControlDynamicLink) {
			// Without a frm or a dialog, Dynamic Link looks for its doctype in locals or cur_list.
			const doctype_field = String(control.df.options || "");
			control.get_options = () => String(this.doc[doctype_field] ?? "");
		}
	}

	/**
	 * The form's rules for the field, with this document and the preview's permissions.
	 * @param {BaseControl} control
	 * @returns {DisplayStatus}
	 */
	get_status(control) {
		const df = control.df;
		if (cint(df.hidden) || cint(df.hidden_due_to_dependency)) return "None";
		// A permlevel the user cannot read: the server has blanked its values.
		if (!this.perm[cint(df.permlevel)]) return "None";
		// The form hides the series once the document is named (form.js refresh_fields).
		if (df.fieldname === "naming_series" && frappe.get_meta(this.doctype)?.autoname === "naming_series:") {
			return "None";
		}

		let status = frappe.perm.get_field_display_status(df, this.doc, this.perm);
		// Rows are added, moved and removed through a frm, and a Button runs a form script.
		if (status === "Write" && (TABLE_FIELDTYPES.has(df.fieldtype) || df.fieldtype === "Button")) {
			status = "Read";
		}
		if (
			status === "Read" &&
			is_empty(this.doc[df.fieldname]) &&
			!SHOWN_WHEN_EMPTY.has(df.fieldtype) &&
			frappe.defaults.is_enabled("hide_empty_read_only_fields")
		) {
			status = "None";
		}
		return status;
	}

	/**
	 * @param {SidePanelPreview} preview
	 * @param {FrappeDoc} doc a copy of preview.doc, which stays as loaded for Back and a revisit
	 */
	load(preview, doc) {
		this.preview = preview;
		this.doc = Object.assign(doc, this.later);
		this.discard();
		for (const fieldname of Object.keys(this.later)) this.changed.add(fieldname);

		const writable = workflow_allows_edit(this.doctype, doc)
			? (preview.write_permlevels || []).map((permlevel) => cint(permlevel))
			: [];
		this.perm = [];
		for (const level of (preview.permlevels || []).map((permlevel) => cint(permlevel))) {
			this.perm[level] = { permlevel: level, read: 1, write: writable.includes(level) ? 1 : 0 };
		}

		const layout = this.layout;
		layout.doc = doc;
		this.panel.prepare_grids(layout, doc);
		layout.refresh(doc);
		// refresh() rebuilds grid_rows, so the rows to bind only exist now.
		this.panel.make_rows_openable(layout);
		this.comments.load(this.doctype, String(doc.name));
	}

	/**
	 * The fields that differ from the loaded document, by fieldname.
	 * @param {Record<string, unknown>} [sent] values on their way to the server: with them, the fields
	 * that were changed since
	 */
	get_changes(sent = {}) {
		/** @type {Record<string, unknown>} */
		const values = {};
		if (!this.preview) return values;
		/** @type {Record<string, unknown>} */
		const before = { ...this.preview.doc, ...sent };
		/** @type {Record<string, unknown>} */
		const now = {};
		for (const fieldname of this.changed) now[fieldname] = this.doc[fieldname];
		if (this.typing) now[this.typing.df.fieldname] = this.typing.get_value();
		for (const [fieldname, value] of Object.entries(now)) {
			const fieldtype = this.layout.fields_dict[fieldname]?.df?.fieldtype;
			if (!same_value(fieldtype, value, before[fieldname])) values[fieldname] = value ?? null;
		}
		return values;
	}

	is_dirty() {
		return Object.keys(this.get_changes()).length > 0;
	}

	discard() {
		this.changed.clear();
		this.typing = null;
	}
}

/**
 * The editor showing the panel's document, if one is: another renderer that wraps the panel (a
 * custom view for some doctype) hides the editors and shows its own view instead.
 * @param {EditableSidePanel} panel
 */
function current_editor(panel) {
	const editor = panel.editor;
	if (!editor?.preview || editor.$wrapper.hasClass("hidden")) return null;
	const { doctype, docname } = panel.current || {};
	return editor.doctype === doctype && editor.preview.doc.name === docname ? editor : null;
}

/**
 * @param {EditableSidePanel} panel
 * @param {Editor} editor
 * @param {() => void} proceed
 */
function confirm_discard(panel, editor, proceed) {
	const name = frappe.utils.escape_html(String(editor.preview?.doc.name ?? ""));
	frappe.warn(
		__("Discard changes?"),
		__("Your changes to {0} {1} are not saved.", [__(editor.doctype), `<strong>${name}</strong>`]),
		() => {
			editor.discard();
			panel.update_editing_state();
			proceed();
		},
		__("Discard"),
	);
}

/**
 * The page changed under the panel, which closes it. When the page is this document's form
 * ("Open in full page", or a link to it), the edits move there, unsaved; otherwise they are gone.
 * @param {Editor} editor
 */
function hand_over_to_form(editor) {
	const values = editor.get_changes();
	if (!editor.preview) return;
	const { name, modified } = editor.preview.doc;
	const [view, doctype, docname] = frappe.get_route() || [];

	if (view !== "Form" || doctype !== editor.doctype || docname !== name) {
		frappe.show_alert({
			message: __("Your changes to {0} {1} were discarded.", [__(editor.doctype), name]),
			indicator: "orange",
		});
		return;
	}

	/** @param {JQuery.TriggeredEvent} _event @param {Form} frm */
	const on_refresh = (_event, frm) => {
		$(document).off("form-refresh", on_refresh);
		if (frm.doctype !== editor.doctype || frm.docname !== name) return;
		if (frm.doc.modified !== modified) {
			frappe.show_alert({
				message: __("{0} {1} was changed since the side panel loaded it; your changes were discarded.", [
					__(editor.doctype),
					name,
				]),
				indicator: "orange",
			});
			return;
		}
		// After the form's own loading calls, so its scripts see the values as typed in.
		frappe.after_ajax(() => frm.set_value(values));
	};
	$(document).on("form-refresh", on_refresh);
}

/**
 * Saves the changed fields and shows the document as the server saved it.
 * @param {EditableSidePanel} panel
 */
async function save(panel) {
	if (panel.saving) return;
	panel.saving = true;
	try {
		// A value still in the focused input lands on blur, and a Link checks it with a request:
		// wait for both, as frappe.app.trigger_primary_action does.
		const active = document.activeElement;
		if (active instanceof HTMLElement && panel.$panel[0]?.contains(active)) active.blur();
		await new Promise((resolve) => setTimeout(resolve, 100));
		await frappe.after_ajax();
		// A validated value is set a few promise ticks after its request settles.
		await new Promise((resolve) => setTimeout(resolve));

		const editor = current_editor(panel);
		const values = editor?.get_changes() || {};
		if (!editor?.preview || !Object.keys(values).length) return;

		const { doctype, name, modified } = editor.preview.doc;
		/** @type {SidePanelPreview} */
		const preview = await frappe.xcall("data_steward.side_panel.save", { doctype, name, values, modified });
		panel.previews[`${doctype}/${name}`] = preview;
		panel.saves = (panel.saves || 0) + 1;
		try {
			// The panel may have moved on while the request ran.
			if (panel.is_open() && panel.current?.doctype === doctype && panel.current.docname === name) {
				// The answer has only what was sent: what was typed since goes over it, still to be saved.
				editor.later = editor.get_changes(values);
				panel.show_preview(doctype, String(name), preview);
			}
		} finally {
			// Also when the answer could not be drawn: the document is saved.
			editor.later = {}; // or the next document would get them
			frappe.show_alert({ message: __("Saved"), indicator: "green" });
			// The panel saves outside any form, so nothing else on the page learns of it.
			// Pages showing this document (e.g. a report) listen for this to refresh.
			$(document).trigger("data_steward:saved", [{ doctype, name }]);
		}
	} catch {
		// frappe.call has shown the server's message; the edits stay for another try.
	} finally {
		panel.saving = false;
	}
}

/** @param {EditableSidePanel} proto */
function patch(proto) {
	if (proto.__data_steward_editable) return;
	proto.__data_steward_editable = true;

	const { make_buttons, open, back, close } = proto;

	proto.make_buttons = function () {
		make_buttons.call(this);

		this.$save = frappe.ui
			.button({
				label: __("Save"),
				variant: "solid",
				css_class: "side-panel-save hidden",
				onclick: () => save(this),
			})
			.prependTo(this.$panel.find(".side-panel-actions"));
		this.$not_saved = $('<span class="side-panel-not-saved hidden"></span>')
			.append(frappe.ui.badge({ label: __("Not Saved"), theme: "orange" }))
			.insertAfter(this.$panel.find(".side-panel-indicator"));

		// Ctrl/Cmd+S saves the panel, not the page under it.
		this.$panel.on("keydown", (e) => {
			if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "s") return;
			e.preventDefault();
			e.stopPropagation();
			this.$save?.trigger("click");
		});

		// The form asks before a reload drops its edits, except in developer mode.
		addEventListener(
			"beforeunload",
			(e) => {
				if (frappe.boot.developer_mode || !current_editor(this)?.is_dirty()) return;
				e.preventDefault();
			},
			{ capture: true },
		);
	};

	proto.update_editing_state = function () {
		const editor = current_editor(this);
		const dirty = Boolean(this.is_open() && editor?.is_dirty());
		const submitted = cint(editor?.doc.docstatus) === 1;
		this.$save
			?.toggleClass("hidden", !dirty)
			.find(".es-button__label")
			.text(submitted ? __("Update") : __("Save"));
		this.$not_saved?.toggleClass("hidden", !dirty);
		this.$panel.find(".side-panel-indicator").toggleClass("hidden", dirty);
	};

	proto.render_doc = function (doctype, preview) {
		const doc = structuredClone(preview.doc);
		this.editors ||= {};
		const editor = (this.editors[doctype] ||= new Editor(this, doctype, doc));

		this.$body.find(".side-panel-doc").addClass("hidden");
		editor.$wrapper.removeClass("hidden");
		this.editor = editor;
		editor.load(preview, doc);
		this.update_editing_state();
	};

	// For scripts of other apps that draw in the panel, as a Vue Component field does.
	proto.save_changes = function () {
		return save(this);
	};

	// Shows the open document as it is now, in place: render() would draw the skeleton first.
	proto.reload_doc = async function () {
		if (!this.current) return;
		const { doctype, docname } = this.current;
		const { saves } = this;
		/** @type {SidePanelPreview} */
		const preview = await frappe.xcall(
			"frappe.desk.doc_preview.get_preview",
			{ doctype, name: docname },
			"GET",
		);
		// A save since then has the newer document, or is about to.
		if (this.saving || this.saves !== saves) return;
		this.previews[`${doctype}/${docname}`] = preview;
		const shown = this.is_open() && this.current?.doctype === doctype && this.current.docname === docname;
		if (shown && !current_editor(this)?.is_dirty()) this.show_preview(doctype, docname, preview);
	};

	proto.open = function (doctype, docname, opts) {
		if (!this.is_open()) this.opened_on = { route: frappe.get_route_str(), path: location.pathname };
		const editor = current_editor(this);
		const same = this.current?.doctype === doctype && this.current.docname === docname;
		if (same || !this.is_open() || !editor?.is_dirty()) return open.call(this, doctype, docname, opts);
		confirm_discard(this, editor, () => open.call(this, doctype, docname, opts));
	};

	proto.back = function () {
		const editor = current_editor(this);
		if (!this.history.length || !editor?.is_dirty()) return back.call(this);
		confirm_discard(this, editor, () => back.call(this));
	};

	// Core closes the panel from its close button, Escape, "Open in full page" (just before it
	// routes) and every route change.
	proto.close = function () {
		const editor = current_editor(this);
		if (!this.is_open() || !editor?.is_dirty()) {
			editor?.discard();
			return close.call(this);
		}

		if (frappe.get_route_str() !== this.opened_on?.route) {
			hand_over_to_form(editor);
			editor.discard();
			return close.call(this);
		}

		// Wait a tick: when a route change is under way the URL has moved by then, and the
		// router's own close() follows once it has parsed the new route.
		setTimeout(() => {
			if (current_editor(this) !== editor || location.pathname !== this.opened_on?.path) return;
			confirm_discard(this, editor, () => close.call(this));
		});
	};
}

// side_panel.bundle.js loads on the first click that opens the panel, and defines the class then:
// patch it as it is assigned, before the panel is built.
if (frappe.ui.SidePanel) {
	patch(/** @type {EditableSidePanel} */ (frappe.ui.SidePanel.prototype));
} else {
	Object.defineProperty(frappe.ui, "SidePanel", {
		configurable: true,
		enumerable: true,
		get: () => undefined,
		set(value) {
			Object.defineProperty(frappe.ui, "SidePanel", {
				configurable: true,
				enumerable: true,
				writable: true,
				value,
			});
			patch(value.prototype);
		},
	});
}
