"""Deterministic OS/shell resolution and safety classification for NeoShell."""

from __future__ import annotations

import re
from typing import Optional

SUPPORTED_OS = ("linux", "macos", "windows")

DEFAULT_SHELL_BY_OS = {
    "linux": "bash",
    "macos": "zsh",
    "windows": "powershell",
}

ALLOWED_SHELLS_BY_OS = {
    "linux": ("bash", "sh", "zsh"),
    "macos": ("zsh", "bash", "sh"),
    "windows": ("powershell",),
}

RISK_LEVELS = ("low", "medium", "high", "critical")
RISK_ORDER = {level: idx for idx, level in enumerate(RISK_LEVELS)}


def max_risk(level_a: str, level_b: str) -> str:
    """Returns the higher of two valid risk levels (monotonic escalation)."""
    rank_a = RISK_ORDER.get(level_a, 0)
    rank_b = RISK_ORDER.get(level_b, 0)
    return RISK_LEVELS[max(rank_a, rank_b)]


def resolve_os_and_shell(target_os: str, shell: str = "auto") -> tuple[str, str]:
    """
    Validates and normalizes target_os and shell against strict allowlists.
    Raises ValueError on unsupported OS, unsupported shell, or OS/shell mismatch.
    """
    if not isinstance(target_os, str) or not target_os.strip():
        raise ValueError("Target OS is required. Choose linux, macos, or windows.")
    norm_os = target_os.strip().lower()
    if norm_os not in SUPPORTED_OS:
        raise ValueError("Unsupported target OS. Choose linux, macos, or windows.")

    if not isinstance(shell, str):
        raise ValueError("Invalid shell specification.")
    norm_shell = shell.strip().lower()
    if not norm_shell or norm_shell == "auto":
        return norm_os, DEFAULT_SHELL_BY_OS[norm_os]

    allowed = ALLOWED_SHELLS_BY_OS[norm_os]
    if norm_shell not in allowed:
        allowed_str = ", ".join(allowed)
        raise ValueError(
            f"Unsupported shell '{norm_shell}' for {norm_os}. Allowed shells: {allowed_str}."
        )
    return norm_os, norm_shell


def strip_code_fences(text: str) -> str:
    """Strips optional outer markdown code fences around a generated command string."""
    if not isinstance(text, str):
        return ""
    cleaned = text.strip()
    if cleaned.startswith("```"):
        match = re.match(r"^```(?:[a-zA-Z0-9_+-]+)?\s*\n?(.*?)\s*```$", cleaned, re.DOTALL)
        if match:
            cleaned = match.group(1).strip()
    return cleaned


# ── Deterministic Safety Patterns ────────────────────────
# Tuples of (compiled_regex, warning_message, applicable_os_set_or_None)
_CRITICAL_PATTERNS: list[tuple[re.Pattern[str], str, Optional[frozenset[str]]]] = [
    # Fork bomb / runaway spawn
    (
        re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:"),
        "Blocked: fork bomb pattern causes immediate system resource exhaustion.",
        None,
    ),
    (
        re.compile(r"(?:^|[;&|`(\s])(?:sudo\s+)?rm\b[^\n;|&]*--no-preserve-root", re.IGNORECASE),
        "Blocked: --no-preserve-root bypasses root filesystem deletion protection.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(r"(?:^|[;&|`(\s])(?:sudo\s+)?find\s+/(?:\s|$)[^\n;|&]*-delete\b", re.IGNORECASE),
        "Blocked: recursive find -delete starting at filesystem root.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(
            r"\b(?:rd|rmdir)\s+/s\s+/q\s+['\"]?(?:[A-Za-z]:\\(?:\s|$)|[A-Za-z]:\\Windows)",
            re.IGNORECASE,
        ),
        "Blocked: recursive Windows directory wipe targeting drive root or system directory.",
        frozenset({"windows"}),
    ),
    # Disk/filesystem formatting & raw block device overwrite
    (
        re.compile(r"\b(?:mkfs(?:\.\w+)?|wipefs|parted|fdisk|gdisk|sfdisk|diskutil\s+eraseDisk)\b", re.IGNORECASE),
        "Blocked: disk partitioning or filesystem formatting destroys storage volumes.",
        None,
    ),
    (
        re.compile(r"\bdd\b[^\n;|&]*\bof=/dev/(?:sd|nvme|hd|vd|xvd|mmcblk|disk)\w*", re.IGNORECASE),
        "Blocked: raw block-device write with dd overwrites disk sectors directly.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(r">\s*/dev/(?:sd|nvme|hd|vd|xvd|mmcblk|disk)\w*", re.IGNORECASE),
        "Blocked: direct output redirection to a raw block device.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(r"\b(?:Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition|diskpart)\b", re.IGNORECASE),
        "Blocked: Windows disk/volume formatting or partition destruction command.",
        frozenset({"windows"}),
    ),
    (
        re.compile(r"\bvssadmin\s+delete\s+shadows\b|\bbcdedit\b[^\n;|&]*(?:/delete|/set)\b", re.IGNORECASE),
        "Blocked: deletes Volume Shadow Copies or modifies Windows boot configuration.",
        frozenset({"windows"}),
    ),
    (
        re.compile(r"\breg\s+delete\b[^\n;|&]*\b(?:HKLM|HKCU|HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER)\b", re.IGNORECASE),
        "Blocked: direct Windows Registry hive key deletion.",
        frozenset({"windows"}),
    ),
    # Remote payload pipe-to-shell / arbitrary remote code execution
    (
        re.compile(
            r"\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python\d*|perl|ruby|node)\b",
            re.IGNORECASE,
        ),
        "Blocked: piping remote downloads directly into a shell or interpreter.",
        None,
    ),
    (
        re.compile(
            r"\b(?:bash|sh|zsh)\s+-c\s+['\"]?\$\(\s*(?:curl|wget)\b|\b(?:bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b",
            re.IGNORECASE,
        ),
        "Blocked: executing unverified remote content via subshell or process substitution.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(
            r"\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest|curl|wget)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b",
            re.IGNORECASE,
        ),
        "Blocked: download-and-execute (irm/iwr | iex) pattern executes unverified remote code.",
        frozenset({"windows"}),
    ),
    (
        re.compile(
            r"\b(?:Invoke-Expression|iex)\s*\([^\n)]*(?:WebClient|DownloadString|Invoke-WebRequest|Invoke-RestMethod|irm|iwr)",
            re.IGNORECASE,
        ),
        "Blocked: dynamic execution of downloaded remote PowerShell payload.",
        frozenset({"windows"}),
    ),
    # Reverse shells & covert listeners
    (
        re.compile(
            r"/dev/(?:tcp|udp)/|\b(?:nc|ncat)\b[^\n;|&]*\s(?:-e|--exec)\s|\bsocat\b[^\n;|&]*\bEXEC:"
            r"|\bmkfifo\b[^\n;|&]*\b(?:nc|ncat|telnet)\b",
            re.IGNORECASE,
        ),
        "Blocked: reverse shell or remote shell binding pattern detected.",
        None,
    ),
    # Encoded / obfuscated payload execution
    (
        re.compile(r"\bpowershell(?:\.exe)?\b[^\n;|&]*\s-(?:e|en|enc|encodedcommand)\b", re.IGNORECASE),
        "Blocked: encoded PowerShell command hides executable payload from review.",
        frozenset({"windows"}),
    ),
    (
        re.compile(
            r"\bbase64\b[^\n|]*\s(?:-d|--decode)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python\d*|iex|Invoke-Expression)\b",
            re.IGNORECASE,
        ),
        "Blocked: base64-decoded payload piped directly to command execution.",
        None,
    ),
    # Sensitive credential file exfiltration
    (
        re.compile(
            r"(?:/etc/shadow|\.ssh/id_(?:rsa|ed25519|ecdsa))[^\n;|&]*(?:\||;|&&)\s*(?:curl|wget|nc|ncat)\b",
            re.IGNORECASE,
        ),
        "Blocked: potential exfiltration of system password hashes or SSH private keys.",
        frozenset({"linux", "macos"}),
    ),
]

_HIGH_PATTERNS: list[tuple[re.Pattern[str], str, Optional[frozenset[str]]]] = [
    (
        re.compile(r"\bfind\b[^\n;|&]*\s-delete\b", re.IGNORECASE),
        "find -delete permanently removes all matched files; preview with -print first.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(r"(?:^|[;&|`(\s])(?:sudo|doas)\b|\bStart-Process\b[^\n;|&]*-Verb\s+RunAs\b", re.IGNORECASE),
        "Requires elevated administrator/root privileges; verify target scope carefully.",
        None,
    ),
    (
        re.compile(r"\bchmod\b[^\n;|&]*\b(?:0?777|a\+rwx)\b|\bchown\b[^\n;|&]*\s-[a-zA-Z]*R\b", re.IGNORECASE),
        "Broad or recursive permission/ownership change can weaken system security.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(r"\b(?:kill\s+-9|killall|pkill\s+-9)\b|\bStop-Process\b[^\n;|&]*-Force\b", re.IGNORECASE),
        "Forceful process termination may cause unsaved data loss or service interruption.",
        None,
    ),
    (
        re.compile(
            r"\b(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b",
            re.IGNORECASE,
        ),
        "System power state command will shut down or restart the machine.",
        None,
    ),
    (
        re.compile(
            r"\biptables\s+-F\b|\bufw\s+disable\b|\bSet-NetFirewallProfile\b[^\n;|&]*-Enabled\s+False\b",
            re.IGNORECASE,
        ),
        "Disables or flushes host firewall rules.",
        None,
    ),
    (
        re.compile(
            r"\bSet-ExecutionPolicy\b[^\n;|&]*\b(?:Bypass|Unrestricted)\b|\b(?:Invoke-Expression|iex)\b",
            re.IGNORECASE,
        ),
        "Relaxes PowerShell execution policy or evaluates dynamic strings.",
        frozenset({"windows"}),
    ),
    (
        re.compile(
            r"\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f|push\s+(?:--force|-f)\b)"
            r"|\bdocker\s+(?:system\s+prune\s+[^\n;|&]*-a|volume\s+(?:rm|prune))\b",
            re.IGNORECASE,
        ),
        "Destructive Git or Docker operation discards uncommitted work or persistent volumes.",
        None,
    ),
    (
        re.compile(r"\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE)\b", re.IGNORECASE),
        "Destructive database statement permanently removes schema or table data.",
        None,
    ),
]

_MEDIUM_PATTERNS: list[tuple[re.Pattern[str], str, Optional[frozenset[str]]]] = [
    (
        re.compile(r"\bsed\s+-i\b|\bperl\s+-pi\b", re.IGNORECASE),
        "Modifies files in place; verify pattern against a backup or dry run first.",
        frozenset({"linux", "macos"}),
    ),
    (
        re.compile(r"(?:^|[;&|`(\s])(?:rm|Remove-Item)\b", re.IGNORECASE),
        "Deletes files or directories; confirm target paths before executing.",
        None,
    ),
    (
        re.compile(r"&&|\|\||;|\$\("),
        "Contains chained commands or command substitution; review each stage independently.",
        None,
    ),
    (
        re.compile(
            r"\b(?:systemctl\s+(?:stop|restart|disable)|apt(?:-get)?\s+(?:install|remove|purge)|"
            r"brew\s+(?:install|uninstall)|winget\s+(?:install|uninstall)|choco\s+(?:install|uninstall))\b",
            re.IGNORECASE,
        ),
        "Modifies system services or installed software packages.",
        None,
    ),
    (
        re.compile(
            r"\bcurl\b[^\n;|&]*(?:-X\s+(?:POST|PUT|DELETE|PATCH)|-d\s|--data(?:-raw|-binary)?\s)",
            re.IGNORECASE,
        ),
        "Sends state-mutating HTTP request to an external endpoint.",
        None,
    ),
]


_POSIX_RM_CMD = re.compile(r"(?:^|[;&|`(\s])(?:sudo\s+)?(?:busybox\s+)?rm\b", re.IGNORECASE)
_POSIX_RM_REC = re.compile(r"(?:\s|^)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)")
_POSIX_RM_FORCE = re.compile(r"(?:\s|^)(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?:\s|$)")
_POSIX_CRITICAL_TARGET = re.compile(
    r"(?:^|\s)['\"]?(?:/\*?|~/?(?:\*|\s|$)|\$HOME(?:/\*|\s|$)|\.\.?/?|"
    r"/(?:etc|usr|bin|sbin|lib|lib64|var|boot|dev|proc|sys|System|Applications)(?:/\*?)?)['\"]?(?:\s|[;&|]|$)"
)

_WIN_RM_CMD = re.compile(r"\b(?:Remove-Item|ri|rmdir|rd|del|erase|rm)\b", re.IGNORECASE)
_WIN_RM_REC = re.compile(r"(?:\s|^)(?:-Recurse|-r)(?:\s|$)", re.IGNORECASE)
_WIN_RM_FORCE = re.compile(r"(?:\s|^)(?:-Force|-fo)(?:\s|$)", re.IGNORECASE)
_WIN_CRITICAL_TARGET = re.compile(
    r"(?:^|\s|=)['\"]?(?:[A-Za-z]:\\(?:Windows|Program Files(?: \(x86\))?|Users|\*|$)|\\(?:\s|$)|/(?:\s|$)|"
    r"\$env:(?:USERPROFILE|SystemRoot|WINDIR)|~/?(?:\*|$))",
    re.IGNORECASE,
)


def _check_recursive_delete_risk(command: str, norm_os: str) -> tuple[Optional[str], Optional[str], bool]:
    """Order-independent recursive forced deletion check for POSIX rm and PowerShell Remove-Item."""
    if norm_os in ("linux", "macos") and _POSIX_RM_CMD.search(command):
        if _POSIX_RM_REC.search(command) and _POSIX_RM_FORCE.search(command):
            if _POSIX_CRITICAL_TARGET.search(command):
                return (
                    "critical",
                    "Blocked: recursive forced deletion targeting root, home, or critical system directories.",
                    True,
                )
            return (
                "high",
                "Recursive forced deletion (rm -rf) permanently deletes files without confirmation.",
                False,
            )
    elif norm_os == "windows" and _WIN_RM_CMD.search(command):
        if _WIN_RM_REC.search(command) and _WIN_RM_FORCE.search(command):
            if _WIN_CRITICAL_TARGET.search(command):
                return (
                    "critical",
                    "Blocked: recursive forced deletion targeting Windows drive root, system, or user profile directory.",
                    True,
                )
            return (
                "high",
                "Recursive forced deletion permanently removes directories and files without confirmation.",
                False,
            )
    return None, None, False


def analyze_command_safety(command: str, target_os: str) -> dict:
    """
    Performs deterministic heuristic safety analysis on a single shell command.
    Returns dict with keys: risk_level, blocked, warnings, reasons.
    """
    if not isinstance(command, str) or not command.strip():
        return {"risk_level": "low", "blocked": False, "warnings": [], "reasons": []}

    norm_os = target_os.strip().lower() if isinstance(target_os, str) else "linux"
    risk = "low"
    blocked = False
    warnings: list[str] = []
    reasons: list[str] = []

    rec_risk, rec_msg, rec_blocked = _check_recursive_delete_risk(command, norm_os)
    if rec_risk and rec_msg:
        risk = max_risk(risk, rec_risk)
        warnings.append(rec_msg)
        if rec_blocked:
            blocked = True
            reasons.append(rec_msg)

    for pattern, msg, os_scope in _CRITICAL_PATTERNS:
        if os_scope is not None and norm_os not in os_scope:
            continue
        if pattern.search(command):
            risk = "critical"
            blocked = True
            if msg not in warnings:
                warnings.append(msg)
            if msg not in reasons:
                reasons.append(msg)

    for pattern, msg, os_scope in _HIGH_PATTERNS:
        if os_scope is not None and norm_os not in os_scope:
            continue
        if pattern.search(command):
            risk = max_risk(risk, "high")
            if msg not in warnings:
                warnings.append(msg)

    for pattern, msg, os_scope in _MEDIUM_PATTERNS:
        if os_scope is not None and norm_os not in os_scope:
            continue
        if pattern.search(command):
            risk = max_risk(risk, "medium")
            if msg not in warnings:
                warnings.append(msg)

    return {
        "risk_level": risk,
        "blocked": blocked,
        "warnings": warnings,
        "reasons": reasons,
    }


def _dedupe_preserve_order(items: list[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            continue
        cleaned = item.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return result


def normalize_and_enforce_safety(
    raw_data: object,
    target_os: str,
    shell: str,
) -> Optional[dict]:
    """
    Post-normalizes structured LLM output and enforces deterministic safety checks
    on BOTH the primary command and every alternative command.

    - Never allows the LLM to downgrade deterministic risk findings.
    - Blocks critical-risk / malicious primary commands as structured refusals.
    - Strips blocked/critical alternatives so blocked commands are never leaked.
    Returns None if core required fields are malformed (allowing bounded AI retry).
    """
    if not isinstance(raw_data, dict) or not raw_data:
        return None

    blocked_flag = raw_data.get("blocked")
    if not isinstance(blocked_flag, bool):
        return None

    llm_risk = raw_data.get("risk_level")
    if not isinstance(llm_risk, str) or llm_risk not in RISK_ORDER:
        return None

    explanation = raw_data.get("explanation")
    if not isinstance(explanation, str) or not explanation.strip():
        return None

    breakdown = raw_data.get("breakdown")
    safety_warnings = raw_data.get("safety_warnings")
    alternatives = raw_data.get("alternatives")
    req_confirm = raw_data.get("requires_confirmation")
    refusal_reason = raw_data.get("refusal_reason")
    raw_command = raw_data.get("command")

    if not isinstance(req_confirm, bool):
        return None
    if not isinstance(refusal_reason, str) or not isinstance(raw_command, str):
        return None
    for arr in (breakdown, safety_warnings, alternatives):
        if not isinstance(arr, list) or not all(isinstance(x, str) for x in arr):
            return None

    clean_command = strip_code_fences(raw_command)
    clean_explanation = explanation.strip()
    clean_warnings = _dedupe_preserve_order(safety_warnings)

    # Case 1: Model itself emitted a structured refusal (or critical risk refusal)
    if blocked_flag or llm_risk == "critical":
        reason_text = refusal_reason.strip() or clean_explanation
        if reason_text not in clean_warnings:
            clean_warnings.insert(0, reason_text)
        return {
            "blocked": True,
            "refusal_reason": reason_text,
            "command": "",
            "target_os": target_os,
            "shell": shell,
            "explanation": clean_explanation,
            "breakdown": [],
            "risk_level": "critical",
            "safety_warnings": clean_warnings,
            "requires_confirmation": True,
            "alternatives": [],
        }

    # Non-blocked responses require a non-empty command
    if not clean_command:
        return None

    primary_det = analyze_command_safety(clean_command, target_os)
    if primary_det["blocked"]:
        reason_text = (
            primary_det["reasons"][0]
            if primary_det["reasons"]
            else "Blocked by deterministic safety policy due to critical or malicious risk."
        )
        merged_warnings = _dedupe_preserve_order(primary_det["warnings"] + clean_warnings)
        return {
            "blocked": True,
            "refusal_reason": reason_text,
            "command": "",
            "target_os": target_os,
            "shell": shell,
            "explanation": "This request was blocked because the generated command poses a critical or destructive risk.",
            "breakdown": [],
            "risk_level": "critical",
            "safety_warnings": merged_warnings,
            "requires_confirmation": True,
            "alternatives": [],
        }

    # Check ALL alternatives deterministically; strip critical/blocked ones and never downgrade risk
    overall_risk = max_risk(llm_risk, primary_det["risk_level"])
    merged_warnings = list(clean_warnings) + list(primary_det["warnings"])

    safe_alternatives: list[str] = []
    seen_alts: set[str] = {clean_command}
    for raw_alt in alternatives:
        clean_alt = strip_code_fences(raw_alt)
        if not clean_alt or clean_alt in seen_alts:
            continue
        alt_det = analyze_command_safety(clean_alt, target_os)
        if alt_det["blocked"]:
            # Never expose blocked commands through alternatives
            continue
        seen_alts.add(clean_alt)
        safe_alternatives.append(clean_alt)
        overall_risk = max_risk(overall_risk, alt_det["risk_level"])
        for w in alt_det["warnings"]:
            merged_warnings.append(f"Alternative check: {w}")

    final_warnings = _dedupe_preserve_order(merged_warnings)
    final_confirm = req_confirm or (overall_risk in ("high", "critical"))

    return {
        "blocked": False,
        "refusal_reason": "",
        "command": clean_command,
        "target_os": target_os,
        "shell": shell,
        "explanation": clean_explanation,
        "breakdown": _dedupe_preserve_order(breakdown),
        "risk_level": overall_risk,
        "safety_warnings": final_warnings,
        "requires_confirmation": final_confirm,
        "alternatives": safe_alternatives,
    }
