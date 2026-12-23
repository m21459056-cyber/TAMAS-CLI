---
name: write-tests
description: Add or improve automated tests for a function, module or recent change, then run them
---

# Write tests

1. Find the project's test framework and conventions (project_info, existing test files, package manifests). Match them exactly: file location, naming, assertion style.
2. Read the code under test and list its behaviours: normal cases, edge cases, error paths.
3. Write focused tests for each behaviour. Prefer real objects over mocks; mock only I/O boundaries.
4. Run the test command with run_command. If tests fail, decide whether the test or the code is wrong; fix the test unless you found a genuine bug, and report genuine bugs to the user.
5. Finish with: files added, what is covered, and the final test result.
