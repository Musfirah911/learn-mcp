# Step 11 notes

- Main database: new Neon project (`frosty-brook-78774563`), branches `step-11` and `step-11-dev`, migrations 0001–0012 applied. Hyperdrive `learn-mcp-step-11` (one new config).
- Enterprise tenant: because of the free plan's 10-Hyperdrive limit, `HYPERDRIVE_ENTERPRISE_1` stays bound to step 10's `learn-mcp-step-10-enterprise-1` (`bf584c4da16e48ada6e3cd0f534b20c7`), so the enterprise tenant shares step 10's enterprise database. Step 11 does not create, reset or migrate anything there.
