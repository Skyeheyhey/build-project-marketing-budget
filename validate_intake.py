import argparse
import json
import math
import sys
from datetime import date
from pathlib import Path


ARCHETYPES = {"commerce", "saas_b2b", "app_growth", "event_brand", "custom"}
PRICING = {"per_input", "per_thousand_input", "per_outcome", "percent_outcome_value", "fixed"}
STATUSES = {"verified", "assumed", "derived", "gap"}


def validate(data):
    errors = []
    warnings = []
    required = {
        "schema_version",
        "project",
        "objective",
        "funnel",
        "acquisition_channels",
        "budget_lines",
        "staffing",
        "contingency",
        "evidence_register",
        "approvals",
    }
    missing = sorted(required - set(data))
    if missing:
        return [f"missing top-level field: {key}" for key in missing], warnings

    if data["schema_version"] != "2.0":
        errors.append("schema_version must be 2.0")

    project = data["project"]
    if project.get("archetype") not in ARCHETYPES:
        errors.append("unsupported project archetype")
    documents = project.get("source_documents", [])
    roles = {item.get("role") for item in documents}
    if len(documents) < 2 or not {"project_introduction", "requirements"}.issubset(roles):
        errors.append("source_documents must include project_introduction and requirements")
    try:
        start = date.fromisoformat(project["period"]["start"])
        end = date.fromisoformat(project["period"]["end"])
        if end < start:
            errors.append("project period end is before start")
    except (KeyError, TypeError, ValueError):
        errors.append("project period must contain valid ISO start and end dates")

    objective = data["objective"]
    target = objective.get("target_value")
    if not isinstance(target, (int, float)) or isinstance(target, bool) or target <= 0:
        errors.append("objective.target_value must be positive")

    stages = sorted(data["funnel"].get("stages", []), key=lambda item: item.get("order", 0))
    if not stages:
        errors.append("at least one funnel stage is required")
        stage_ids = set()
    else:
        stage_ids = {stage.get("id") for stage in stages}
        if len(stage_ids) != len(stages):
            errors.append("funnel stage ids must be unique")
        if data["funnel"].get("outcome_stage_id") != stages[-1].get("id"):
            errors.append("outcome_stage_id must be the final funnel stage")
        for stage in stages[:-1]:
            rate = stage.get("conversion_to_next")
            if (
                not isinstance(rate, (int, float))
                or isinstance(rate, bool)
                or not 0 < rate <= 1
            ):
                errors.append(f"invalid conversion_to_next for stage {stage.get('id')}")
            if stage.get("status") not in STATUSES:
                errors.append(f"invalid status for stage {stage.get('id')}")

    channels = data.get("acquisition_channels", [])
    if not channels:
        errors.append("at least one acquisition channel is required")
    share_total = sum(item.get("outcome_share", 0) for item in channels)
    if not math.isclose(share_total, 1, abs_tol=1e-6):
        errors.append(f"channel outcome_share must sum to 1; got {share_total}")
    for channel in channels:
        channel_id = channel.get("id", "unknown")
        if channel.get("entry_stage_id") not in stage_ids:
            errors.append(f"unknown entry_stage_id for channel {channel_id}")
        if channel.get("pricing_model") not in PRICING:
            errors.append(f"unknown pricing_model for channel {channel_id}")
        if channel.get("status") not in STATUSES:
            errors.append(f"invalid status for channel {channel_id}")
        paid = channel.get("paid_fraction")
        if (
            not isinstance(paid, (int, float))
            or isinstance(paid, bool)
            or not 0 <= paid <= 1
        ):
            errors.append(f"paid_fraction must be 0..1 for channel {channel_id}")
        override = channel.get("conversion_override")
        if override is not None and (
            not isinstance(override, (int, float))
            or isinstance(override, bool)
            or not 0 < override <= 1
        ):
            errors.append(f"conversion_override must be null or 0..1 for channel {channel_id}")
        if (
            channel.get("pricing_model") == "percent_outcome_value"
            and objective.get("value_per_outcome") is None
        ):
            errors.append(f"value_per_outcome is required for channel {channel_id}")

    for group_name in ("budget_lines", "staffing"):
        for item in data.get(group_name, []):
            if item.get("status") not in STATUSES:
                errors.append(
                    f"invalid status in {group_name}: {item.get('id', 'unknown')}"
                )

    contingency = data["contingency"]
    if contingency.get("included_in_base") is not False:
        errors.append("contingency must remain outside the base plan")
    if contingency.get("mode") not in {"fixed_amount", "percent_base"}:
        errors.append("unsupported contingency mode")
    value = contingency.get("value")
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or value < 0
    ):
        errors.append("contingency value must be non-negative")

    for claim in data.get("evidence_register", []):
        claim_id = claim.get("claim_id", "unknown")
        if claim.get("status") not in STATUSES:
            errors.append(f"invalid evidence status for {claim_id}")
        if claim.get("status") == "assumed" and (
            not claim.get("owner") or not claim.get("expiry")
        ):
            errors.append(f"assumption {claim_id} requires owner and expiry")
        if claim.get("status") == "gap":
            warnings.append(f"unresolved evidence gap: {claim_id}")

    approvals = data["approvals"]
    for gate in ("gate_G1", "gate_G2", "gate_G3_external"):
        if not isinstance(approvals.get(gate), bool):
            errors.append(f"{gate} must be boolean")
    if approvals.get("gate_G2") and not approvals.get("gate_G1"):
        errors.append("G2 cannot be true before G1")
    if approvals.get("gate_G3_external") and not approvals.get("gate_G2"):
        errors.append("G3 cannot be true before G2")

    return errors, warnings


def main():
    parser = argparse.ArgumentParser(
        description="Validate a project marketing budget intake."
    )
    parser.add_argument("intake", type=Path)
    args = parser.parse_args()
    try:
        data = json.loads(args.intake.read_text(encoding="utf-8"))
    except Exception as exc:
        print(
            json.dumps(
                {"valid": False, "errors": [str(exc)], "warnings": []},
                ensure_ascii=False,
                indent=2,
            )
        )
        return 1

    errors, warnings = validate(data)
    print(
        json.dumps(
            {"valid": not errors, "errors": errors, "warnings": warnings},
            ensure_ascii=False,
            indent=2,
        )
    )
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())

