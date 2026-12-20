// specs/config-file.md#pi-dent-dir
// Why: a test that points HOME at a private directory expects the global layer and databases under
// <HOME>/.pi/pi-dent; an inherited PI_DENT_DIR (set when pi-dent runs inside a host application) would move them.
// node --test runs each file in its own process, so deleting it at import isolates the whole file.
delete process.env.PI_DENT_DIR;
