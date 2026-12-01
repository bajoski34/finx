#!/usr/bin/env node

import { Command } from 'commander';
import { findAdapters, getManifest, listAdapters } from '@finxjs/adapters';

const program = new Command();

program
  .name('finx')
  .description('Fintech framework CLI for managing adapters, sandbox, and development')
  .version('0.1.0');

// Adapter commands
const adapterCmd = program
  .command('adapter')
  .description('Manage fintech adapters');

adapterCmd
  .command('new <name>')
  .description('Create a new adapter')
  .option('-t, --type <type>', 'Adapter type (payment, payout, kyc)', 'payment')
  .action((name, options) => {
    console.log(`🚀 Creating new ${options.type} adapter: ${name}`);
    // TODO: Implement adapter scaffolding
  });

adapterCmd
  .command('list')
  .description('List available adapters')
  .option('-c, --currency <code>', 'Only adapters that support this currency')
  .option('-r, --rail <rail>', 'Only adapters that support this rail (bank_transfer, stablecoin, ...)')
  .option('--json', 'Print JSON')
  .action((options) => {
    const manifests = options.currency || options.rail
      ? findAdapters({ currency: options.currency, rail: options.rail, includePlanned: true })
      : listAdapters();
    if (options.json) {
      console.log(JSON.stringify(manifests, null, 2));
      return;
    }
    console.log('Available adapters:\n');
    for (const m of manifests) {
      const name = (m.displayName ?? m.key).padEnd(12);
      const maturity = `[${m.maturity ?? 'unknown'}]`.padEnd(10);
      console.log(`  ${m.key.padEnd(12)} ${name} ${maturity} ${m.capabilities.rails.join(', ')}`);
    }
  });

adapterCmd
  .command('info <key>')
  .description('Show what an adapter supports and how to configure it')
  .action((key) => {
    const m = getManifest(key);
    if (!m) {
      console.error(`Unknown adapter "${key}". Run "finx adapter list".`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(m, null, 2));
  });

// Sandbox commands
program
  .command('sandbox')
  .description('Start development sandbox')
  .option('-p, --port <port>', 'Port number', '3001')
  .action((options) => {
    console.log(`🏖️  Starting sandbox on port ${options.port}`);
    // TODO: Implement sandbox server
  });

// Route testing commands
program
  .command('routes')
  .description('Test routing policies')
  .command('test')
  .description('Test routing configuration')
  .action(() => {
    console.log('🧪 Testing routing policies...');
    // TODO: Implement route testing
  });

// Reconciliation commands
program
  .command('recon')
  .description('Reconciliation utilities')
  .command('import <file>')
  .description('Import reconciliation statements')
  .action((file) => {
    console.log(`📊 Importing reconciliation file: ${file}`);
    // TODO: Implement reconciliation import
  });

program.parse();