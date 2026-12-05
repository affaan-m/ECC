# Huawei: read-only SSH without implicit CLI changes

Use this reference when collecting a small, explicitly approved set of Huawei
`display` commands. Check the installed Netmiko driver and the device/version
command reference before connecting. A command starting with `display` can still
disclose secrets or produce expensive output; the prefix alone is not approval.

The normal Huawei driver can change terminal pagination during session setup and
handle interactive login notices. A read-only collector should not inherit those
actions accidentally. The example below removes them, requires a separately
verified `known_hosts` file, and rejects commands outside its allowlist.

## Explicitly scoped adapter

This example uses existing Netmiko and Paramiko dependencies; it adds no package,
installer, background service, telemetry, credential store, or network discovery.
It does not connect on import or construction. `open()` is the explicit connection
boundary. Review the hooks again when changing Netmiko versions.

```python
import re
from pathlib import Path

from netmiko.huawei.huawei import HuaweiSSH


class ReadOnlyPolicyError(RuntimeError):
    pass


class HuaweiReadOnly(HuaweiSSH):
    """An application guard, not a sandbox against arbitrary Python code."""

    _read_prompt = r"(?m:^[ \t]*<[^<>\r\n]+>[ \t\r]*$)"
    _extract_prompt = r"(?m:^[ \t]*<([^<>\r\n]+)>[ \t\r]*$)"
    _question = r"(?im:^.*(?:\[\s*y\s*/\s*n\s*\]|\[\s*yes\s*/\s*no\s*\]).*$)"
    _password_change = r"(?im:^\s*(?:new|old|current|confirm)\s+password\s*:\s*$)"

    def __init__(self, *, host, username, password, known_hosts_file,
                 allowed_commands):
        if not host or any(c.isspace() for c in host) or "/" in host:
            raise ReadOnlyPolicyError("An explicit host is required")
        commands = tuple(allowed_commands)
        if not commands or any(
            not isinstance(cmd, str) or not cmd.startswith("display ")
            or any(ord(char) < 32 for char in cmd)
            or any(char in cmd for char in (";", "|", "?"))
            for cmd in commands
        ):
            raise ReadOnlyPolicyError("Invalid query allowlist")
        key_path = Path(known_hosts_file).absolute()
        for component in (key_path, *key_path.parents):
            info = component.lstat()
            if component.is_symlink() or getattr(info, "st_file_attributes", 0) & 0x400:
                raise ReadOnlyPolicyError("Redirected known_hosts paths are rejected")
        if not key_path.is_file() or key_path.stat().st_nlink != 1:
            raise ReadOnlyPolicyError("A regular known_hosts file is required")
        self.allowed_commands = frozenset(commands)
        self._approved_prompt = None
        super().__init__(
            host=host, username=username, password=password, device_type="huawei",
            auto_connect=False, ssh_strict=True, system_host_keys=False,
            alt_host_keys=True, alt_key_file=str(key_path), ssh_config_file=None,
            allow_agent=False, use_keys=False, allow_auto_change=False,
            session_log=None, conn_timeout=10, auth_timeout=20, banner_timeout=15,
            read_timeout_override=None, fast_cli=False,
        )

    def open(self):
        self._approved_prompt = None
        try:
            self._open()
        except Exception:
            self.password = ""
            self.disconnect()
            raise
        self.password = ""  # Does not guarantee erasure of transient Python copies.
        return self

    def special_login_handler(self, delay_factor=1.0):
        self._approved_prompt = None
        # No inner capture group: Netmiko's re.split must retain the whole prompt.
        pattern = f"(?:{self._read_prompt}|{self._question}|{self._password_change})"
        data = self.read_until_pattern(pattern=pattern, read_timeout=20)
        if re.search(self._question, data) or re.search(self._password_change, data):
            raise ReadOnlyPolicyError("Interactive login requires operator review")
        match = re.search(self._extract_prompt, data)
        if match is None:
            raise ReadOnlyPolicyError("A user-view prompt was not confirmed")
        self._approved_prompt = match.group(1).strip()

    def session_preparation(self):
        if self._approved_prompt is None:
            raise ReadOnlyPolicyError("Login has not been verified")
        self.ansi_escape_codes = True
        self.base_prompt = self._approved_prompt
        # No system-view, screen-length, confirmation response, or save.

    def send_command(self, command_string, *, read_timeout=20, **kwargs):
        if command_string not in self.allowed_commands or kwargs:
            raise ReadOnlyPolicyError("Query not authorized")
        if not 0 < read_timeout <= 30:
            raise ReadOnlyPolicyError("Read timeout exceeds the query budget")
        data = super().send_command(
            command_string, read_timeout=read_timeout, cmd_verify=True,
            use_textfsm=False, use_ttp=False, use_genie=False,
        )
        if re.search(r"(?i)--\s*more\s*--", data):
            raise ReadOnlyPolicyError("Paginated output requires operator review")
        return data

    def cleanup(self, command="quit"):
        return None  # disconnect() closes the transport without sending CLI commands.

    def _deny(self, *args, **kwargs):
        raise ReadOnlyPolicyError("Operation outside read-only collection")

    send_command_timing = _deny
    send_config_set = _deny
    send_config_from_file = _deny
    config_mode = _deny
    enable = _deny
    save_config = _deny
    commit = _deny
```

An application should obtain credentials inside a trusted local process, construct
the adapter, call `open()`, run only the reviewed queries, and always call
`disconnect()` in `finally`. Passing `password` to the adapter does not require
putting it in source, arguments, environment variables, a transcript, or an agent
prompt. For an agent-assisted workflow, keep credential entry and use outside the
model. A local `getpass` prompt is suitable for an operator-run terminal program;
it is not a request for the operator to paste a password into chat.

For example, the caller's approved query tuple might contain
`display ip interface brief` and `display ssh server status`, after verifying those
commands for the target product and version. The returned strings stay in the
trusted caller; the adapter does not redact or authorize their disclosure.

## Prompt regression testing

Use the real `BaseConnection.read_until_pattern` implementation when testing this
adapter. Stubbing it to return a complete prompt hides an important failure:
an inner capture group around only the hostname can cause Netmiko to return the
hostname without `<` and `>`. Keep the read pattern noncapturing; extract the
hostname in a separate match after reading.

Test a complete prompt, a prompt split across channel reads, an informational
warning followed by a prompt, an interactive password-change question, and a
mandatory password-change prompt. The first three should reach user view without
CLI writes. The latter two must stop without sending `Y`, `N`, or `save`.

## Boundaries

- Verify the SSH host key through an independent trusted channel first. Collecting
  a key over the same untrusted connection does not authenticate that connection.
- Keep session logging and Netmiko/Paramiko debug logging disabled during login.
  Exception messages and command output can contain sensitive device information;
  report fixed error codes rather than raw exception text to an agent or shared log.
- An SSH login warning is not permission to change a password, accept a risk,
  disable auto-configuration, change algorithms, or persist configuration.
- Pagination may cause a bounded read failure. Handle it as a separate reviewed
  terminal/session decision rather than silently changing the device setup.
- The inherited Python object still has low-level transport APIs. The allowlist
  protects the application path, not untrusted code running in the same process.
- This example does not implement serial-console onboarding, file transfers,
  debugging, NETCONF, upgrades, or a credential broker. Those need their own scope.
- No absolute secure-memory deletion is claimed. Clearing a reference does not
  erase all copies retained by Python, the SSH library, or the operating system.

## Validation scope

The adapter example has offline regression coverage against the real Netmiko
reader using synthetic prompts. Compatibility is checked with Python 3.12,
Netmiko 4.8.0, and Paramiko 5.1.0 on Windows. The tests do not establish connections
or certify compatibility with every Huawei product or firmware release. Use the
versions reviewed for your own environment; this reference installs nothing.

See the [Netmiko Huawei driver](https://github.com/ktbyers/netmiko/blob/develop/netmiko/huawei/huawei.py)
when reviewing setup behavior for a different Netmiko version.
