# Copyright (c) 2026, Avunu LLC and contributors
# For license information, please see license.txt

from typing import cast

import frappe
from frappe import _
from frappe.model.document import Document

capabilities = {
	"global_bulk_merge": "Bulk Merge",
	"item_convert_to_variant": "Convert to Variant",
	"file_merge": "File Merge",
	"payment_entry_set_clearance_date": "Payment Entry Set Clearance Date",
	"journal_entry_manually_clear": "Journal Entry Manually Clear",
	"journal_entry_remove_clearance": "Journal Entry Remove Clearance",
}


class DataStewardSettings(Document):
	# begin: auto-generated types
	# This code is auto-generated. Do not modify anything in this block.

	from typing import TYPE_CHECKING

	if TYPE_CHECKING:
		from frappe.types import DF

		file_merge: DF.Check
		global_bulk_merge: DF.Check
		item_convert_to_variant: DF.Check
		journal_entry_manually_clear: DF.Check
		journal_entry_remove_clearance: DF.Check
		payment_entry_set_clearance_date: DF.Check
	# end: auto-generated types


@frappe.whitelist()
def assert_capability(capability: str) -> None:
	"""
	Check if a Data Steward capability is enabled prior to exposing or using it.

	:param capability: The capability to check, a key of `capabilities`. Not a `Literal` type:
		Frappe checks a whitelisted method's types, and an unknown name has its own answer here.
	:type capability: str
	:raises frappe.PermissionError: If the capability is not enabled.
	:raises frappe.DoesNotExistError: If the Data Steward Settings document does not exist.
	:raises frappe.ValidationError: If the capability is not recognized.
	"""
	try:
		settings = cast(DataStewardSettings, frappe.get_cached_doc("Data Steward Settings"))
	except frappe.DoesNotExistError:
		frappe.throw(
			_("Data Steward Settings document does not exist."),
			exc=frappe.DoesNotExistError,
		)

	if capability not in capabilities:
		frappe.throw(_("Invalid capability: {0}").format(capability), exc=frappe.ValidationError)

	# Check if the capability is enabled
	if not getattr(settings, capability, False):
		capability_label = capabilities.get(capability, capability)
		frappe.throw(
			_("The {0} capability is not enabled.").format(capability_label),
			exc=frappe.PermissionError,
		)


@frappe.whitelist()
def check_capability(capability: str) -> bool:
	"""
	Check if a Data Steward capability is enabled without throwing errors.

	:param capability: The capability to check, a key of `capabilities`. Not a `Literal` type:
		Frappe checks a whitelisted method's types, and an unknown name has its own answer here.
	:type capability: str
	:returns: True if the capability is enabled, False otherwise.
	:rtype: bool
	"""
	try:
		settings = cast(DataStewardSettings, frappe.get_cached_doc("Data Steward Settings"))
	except frappe.DoesNotExistError:
		return False

	if capability not in capabilities:
		return False

	# Check if the capability is enabled
	return bool(getattr(settings, capability, False))


def require_roles(*roles: str) -> None:
	"""
	Require the session user to hold at least one of `roles` before a
	Data Steward capability is used. Administrator always passes.

	A capability being enabled in Data Steward Settings only says the tool is
	available on this site; this says *who* may use it.

	:param roles: The permitted roles.
	:raises frappe.PermissionError: If the user holds none of `roles`.
	"""
	frappe.only_for(list(roles), message=True)
