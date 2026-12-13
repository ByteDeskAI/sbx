// A command check. It passes when the gateway answers for this run and not for another one.
void fetch(`${process.env['FRONT']}/api/ready`).then((response) => {
  process.exitCode = response.ok && response.headers.get('x-sbx-run-id') === process.env['SBX_RUN_ID'] ? 0 : 1;
}, () => { process.exitCode = 1; });
