# Security Policy

## Reporting a Vulnerability

The security of TAMAS-CLI and its users is important.

If you discover a potential security vulnerability, please report it responsibly.

**Do not disclose exploitable vulnerability details in public GitHub issues, discussions, or pull requests.**

Until a dedicated private security reporting channel is established, contact the repository owner through their GitHub profile:

https://github.com/m21459056-cyber

When reporting a vulnerability, include:

- A clear description of the issue.
- The affected version, component, or feature.
- Steps to reproduce the issue, if safe to share privately.
- The potential security impact.
- Any suggested mitigation, if known.

Please avoid including real API keys, passwords, access tokens, personal data, or other secrets in your report.

## Scope

Security reports relevant to TAMAS-CLI may include:

- Unauthorized command or tool execution.
- Permission and approval system bypasses.
- Exposure or insecure storage of API keys and credentials.
- Authentication and authorization weaknesses.
- Path traversal and unsafe file access.
- Unsafe handling of untrusted input.
- Vulnerabilities in provider, MCP, or custom tool integrations.
- Sensitive information disclosure.

## Security Guidelines

TAMAS-CLI contributors should:

- Never commit credentials, API keys, tokens, or private configuration files.
- Keep secret values out of logs, error messages, and diagnostic output.
- Preserve permission checks and execution safeguards.
- Validate untrusted input at system boundaries.
- Avoid weakening security controls to bypass tests or simplify implementation.
- Review dependencies and their security advisories before introducing or updating them.

## Supported Versions

TAMAS-CLI is actively developed. Security fixes are prioritized for the latest maintained version.

No formal long-term support (LTS) policy is currently defined.

## Disclosure Policy

Please allow the maintainer reasonable time to investigate and address a reported vulnerability before publicly disclosing technical details.

The maintainer will assess the report, determine its impact, and work toward an appropriate fix.

Security reports should be handled constructively and confidentially.

## Disclaimer

This policy describes the project's intended security reporting and development practices. It does not guarantee that every vulnerability can be prevented or that a specific response time is available.
