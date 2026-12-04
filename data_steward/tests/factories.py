# Copyright (c) 2026, Avunu LLC and contributors
# For license information, please see license.txt

"""Factories that return real, inserted documents. Everything here is
prefixed `_DS Test` so it is recognisable in a database someone is
debugging, and self-contained: `data_steward` is a generic Frappe/ERPNext
add-on, so these do not import any other app's factories even when apps
share a bench's test site.

Documents post against the test site's default company (see `company()`),
purely because a test site needs one - not because `data_steward` has any
opinion about it.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast

import frappe
import frappe.defaults
from frappe.utils import nowdate

if TYPE_CHECKING:
	from frappe.core.doctype.user.user import User

PREFIX = "_DS Test"


def company() -> str:
	"""The test site's default company, or its only company if no default is set."""
	return cast(
		str,
		frappe.defaults.get_global_default("company") or frappe.db.get_value("Company", {}, "name"),
	)


def _insert(doc: Any, *, submit: bool = False) -> Any:
	doc.insert(ignore_permissions=True)
	if submit:
		doc.submit()
	return doc


def make_settings(**capabilities: int) -> Any:
	"""The Data Steward Settings Single, with the given capabilities set.

	Capabilities not passed are left as they are - callers that need a known
	baseline should pass every capability they care about.
	"""
	settings = frappe.get_doc("Data Steward Settings")
	for capability, value in capabilities.items():
		settings.set(capability, value)
	settings.save(ignore_permissions=True)
	return settings


def set_capability(capability: str, value: int) -> None:
	"""Set one Data Steward Settings capability through `.save()`, so the
	`frappe.get_cached_doc` read inside `assert_capability`/`check_capability`
	actually sees it - a bare `.set()` with no save leaves the cached Single
	(and the database) untouched."""
	settings = frappe.get_doc("Data Steward Settings")
	settings.set(capability, value)
	settings.save(ignore_permissions=True)


def make_item(item_code: str = f"{PREFIX}-Item", *, is_sales_item: int = 1, **fields: Any) -> Any:
	"""An Item. Idempotent on `item_code`."""
	if frappe.db.exists("Item", item_code):
		return frappe.get_doc("Item", item_code)
	return _insert(
		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": item_code,
				"item_name": fields.pop("item_name", item_code),
				"item_group": fields.pop("item_group", "All Item Groups"),
				"stock_uom": fields.pop("stock_uom", "Nos"),
				"is_stock_item": fields.pop("is_stock_item", 1),
				"is_sales_item": is_sales_item,
				**fields,
			}
		)
	)


def make_item_template(
	item_code: str = f"{PREFIX}-Template", *, attribute: str = "Colour", **fields: Any
) -> Any:
	"""A variant template Item with one attribute (`Colour`, an existing
	stock Item Attribute), for `hooks.item.convert_to_variant`."""
	if frappe.db.exists("Item", item_code):
		return frappe.get_doc("Item", item_code)
	return _insert(
		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": item_code,
				"item_name": item_code,
				"item_group": fields.pop("item_group", "All Item Groups"),
				"stock_uom": fields.pop("stock_uom", "Nos"),
				"is_stock_item": 1,
				"has_variants": 1,
				"attributes": [{"attribute": attribute}],
				**fields,
			}
		)
	)


def _bank_gl_account(name: str = f"{PREFIX} Bank") -> str:
	abbr = frappe.get_cached_value("Company", company(), "abbr")
	full_name = f"{name} - {abbr}"
	if frappe.db.exists("Account", full_name):
		return full_name
	parent = cast(
		str,
		frappe.db.get_value("Account", {"company": company(), "account_type": "Bank", "is_group": 1}, "name"),
	)
	acc = _insert(
		frappe.get_doc(
			{
				"doctype": "Account",
				"company": company(),
				"account_name": name,
				"parent_account": parent,
				"account_type": "Bank",
				"is_group": 0,
			}
		)
	)
	return cast(str, acc.name)


def make_bank_account(name: str = f"{PREFIX} Checking") -> Any:
	"""A Bank Account, idempotent on its derived name (`<name> - <bank>`)."""
	bank_name = f"{PREFIX} Bank Co"
	if not frappe.db.exists("Bank", bank_name):
		_insert(frappe.get_doc({"doctype": "Bank", "bank_name": bank_name}))
	docname = f"{name} - {bank_name}"
	if frappe.db.exists("Bank Account", docname):
		return frappe.get_doc("Bank Account", docname)
	return _insert(
		frappe.get_doc(
			{
				"doctype": "Bank Account",
				"account_name": name,
				"bank": bank_name,
				"account": _bank_gl_account(),
				"company": company(),
			}
		)
	)


def make_bank_transaction(*, date: str = "2020-01-01", deposit: float = 100, **fields: Any) -> Any:
	bank_account = fields.pop("bank_account", None) or make_bank_account().name
	# ERPNext refuses a Bank Transaction whose currency differs from its GL account's, and the
	# test company's currency is not always USD, so take the currency from the account.
	gl_account = frappe.db.get_value("Bank Account", bank_account, "account")
	currency = frappe.db.get_value("Account", gl_account, "account_currency")
	return _insert(
		frappe.get_doc(
			{
				"doctype": "Bank Transaction",
				"date": date,
				"bank_account": bank_account,
				"deposit": deposit,
				"currency": currency,
				**fields,
			}
		)
	)


def make_journal_entry(*, amount: float = 25, submit: bool = True, **fields: Any) -> Any:
	account1 = _bank_gl_account()
	account2 = cast(
		str,
		frappe.db.get_value("Account", {"company": company(), "is_group": 0, "account_type": "Cash"}, "name"),
	)
	return _insert(
		frappe.get_doc(
			{
				"doctype": "Journal Entry",
				"voucher_type": "Journal Entry",
				"posting_date": fields.pop("posting_date", nowdate()),
				"company": company(),
				"accounts": [
					{"account": account1, "debit_in_account_currency": amount},
					{"account": account2, "credit_in_account_currency": amount},
				],
				**fields,
			}
		),
		submit=submit,
	)


def make_cleared_journal_entry(
	*, clearance_date: str = "2020-02-02", amount: float = 25, **fields: Any
) -> Any:
	"""A Journal Entry with a matching Bank Transaction that references it
	through its `payment_entries` child table, the shape
	`manually_clear_journal_entry` looks for. `fields` go to the Journal Entry."""
	je = make_journal_entry(amount=amount, **fields)
	make_bank_transaction(
		date=clearance_date,
		deposit=amount,
		description="clearance probe",
		payment_entries=[
			{"payment_document": "Journal Entry", "payment_entry": je.name, "allocated_amount": amount}
		],
	)
	return je


def make_payment_entry(*, reference_no: str = "_DS-PROBE-1", submit: bool = True, **fields: Any) -> Any:
	paid_from = _bank_gl_account()
	paid_to = cast(
		str,
		frappe.db.get_value("Account", {"company": company(), "is_group": 0, "account_type": "Cash"}, "name"),
	)
	amount = fields.pop("paid_amount", 100)
	return _insert(
		frappe.get_doc(
			{
				"doctype": "Payment Entry",
				"payment_type": "Internal Transfer",
				"posting_date": fields.pop("posting_date", nowdate()),
				"company": company(),
				"paid_from": fields.pop("paid_from", paid_from),
				"paid_to": fields.pop("paid_to", paid_to),
				"paid_amount": amount,
				"received_amount": amount,
				"reference_no": reference_no,
				# A fixed, early cheque date, so the clearance dates tests set are
				# not refused as earlier than it (see `hooks.clearance`)
				"reference_date": fields.pop("reference_date", "2021-01-01"),
				**fields,
			}
		),
		submit=submit,
	)


def make_user(email: str, *roles: str) -> User:
	"""A System User holding exactly `roles` (plus the automatic ones), for
	the role checks in front of every whitelisted endpoint. Idempotent on
	`email`; an existing user has its roles reset to `roles`."""
	if frappe.db.exists("User", email):
		user = frappe.get_doc("User", email)
	else:
		user = _insert(
			frappe.get_doc(
				{
					"doctype": "User",
					"email": email,
					"first_name": email.split("@")[0],
					"user_type": "System User",
					"send_welcome_email": 0,
				}
			)
		)
	user = cast("User", user)
	user.flags.ignore_permissions = True
	user.set("roles", [])
	user.add_roles(*roles)
	return user


def make_file(
	content: bytes | None = None, *, file_name: str = f"{PREFIX} file.txt", is_private: int = 0, **fields: Any
) -> Any:
	"""A File with `content` (a new random content when None), written to the
	test site's files, owned by the session user. Frappe's own rollback
	removes the content again when the test's transaction is rolled back."""
	if content is None:
		content = frappe.generate_hash(length=32).encode()
	return _insert(
		frappe.get_doc(
			{
				"doctype": "File",
				"file_name": file_name,
				"content": content,
				"is_private": is_private,
				**fields,
			}
		)
	)
