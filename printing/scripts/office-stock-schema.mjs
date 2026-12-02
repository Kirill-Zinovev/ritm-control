import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const migrationTag = '0003_printing_stocks';
const retirementTag = '0004_printing_retirements';
const creationTag = '0005_printing_stock_creation';
const sheetTotalsTag = '0006_printing_fbs_fbo_sheets';
const sheetDeletionTag = '0007_printing_fbs_fbo_deleted_at';
const sheetTotalsTable = 'printing_fbs_fbo_sheets';
const sheetTotalsColumns = {
  work_date: 'TEXT', employee_id: 'TEXT', employee_name: 'TEXT',
  acrylic_fbs: 'INTEGER', acrylic_fbo: 'INTEGER', pet_fbs: 'INTEGER', pet_fbo: 'INTEGER',
  updated_at: 'TEXT', revision: 'INTEGER',
};

function columns(db, table) {
  return new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name));
}

function stockSchema(db) {
  const supplies = columns(db, 'printing_supplies');
  const positions = columns(db, 'printing_positions');
  if (!supplies.has('department') || !positions.has('revision')) {
    throw new Error('Не подтверждена схема действующей базы Печати.');
  }
  const present = [
    supplies.has('kind'), supplies.has('stock_destination'),
    supplies.has('stock_source_revision'), positions.has('stock_archived'),
  ];
  if (present.some(Boolean) && !present.every(Boolean)) {
    throw new Error('Миграция запасов установлена частично.');
  }
  return present.every(Boolean);
}

function sheetTotalsSchema(db) {
  const found = db.prepare(`PRAGMA table_info(${sheetTotalsTable})`).all();
  if (!found.length) return false;
  const byName = new Map(found.map(column => [column.name,column]));
  if (Object.entries(sheetTotalsColumns).some(([name,type]) => byName.get(name)?.type !== type ||
      byName.get(name)?.notnull !== 1) || byName.get('work_date')?.pk !== 1 || byName.get('employee_id')?.pk !== 2 ||
      found.filter(column => column.pk > 0).length !== 2) {
    throw new Error('Схема учёта листов FBS/FBO не подтверждена.');
  }
  return true;
}

function sheetDeletionSchema(db) {
  const deletedAt = db.prepare(`PRAGMA table_info(${sheetTotalsTable})`).all().find(column => column.name === 'deleted_at');
  if (!deletedAt) return false;
  if (deletedAt.type !== 'TEXT' || deletedAt.notnull !== 0 || deletedAt.pk !== 0) {
    throw new Error('Схема удаления записей FBS/FBO не подтверждена.');
  }
  return true;
}

export async function ensureOfficeStockSchema(dbFile, migrations) {
  if (!path.isAbsolute(dbFile) || !(await stat(dbFile)).isFile()) {
    throw new Error('Не найден файл действующей базы Печати.');
  }
  const stockMigrations = migrations.filter(step => step.tag === migrationTag);
  const statements = stockMigrations[0]?.statements;
  if (stockMigrations.length!==1 || !Array.isArray(statements) || statements.length!==4 ||
      statements.some(sql => typeof sql!=='string' || !sql.trim())) {
    throw new Error('В комплекте отсутствует миграция запасов Печати.');
  }
  const retirementMigrations = migrations.filter(step => step.tag === retirementTag);
  const retirement = retirementMigrations[0]?.statements;
  if (retirementMigrations.length && (retirementMigrations.length !== 1 || !Array.isArray(retirement) ||
      retirement.length !== 1 || typeof retirement[0] !== 'string' || !retirement[0].trim())) {
    throw new Error('Миграция архива поставок Печати не подтверждена.');
  }
  const creationMigrations = migrations.filter(step => step.tag === creationTag);
  const creation = creationMigrations[0]?.statements;
  if (creationMigrations.length && (creationMigrations.length !== 1 || !Array.isArray(creation) ||
      creation.length !== 1 || typeof creation[0] !== 'string' ||
      creation[0].trim().replace(/;$/, '') !== 'ALTER TABLE printing_supplies ADD COLUMN stock_created_at TEXT')) {
    throw new Error('Миграция даты создания запасов Печати не подтверждена.');
  }
  const sheetMigrations = migrations.filter(step => step.tag === sheetTotalsTag);
  const sheetStatements = sheetMigrations[0]?.statements;
  const createSheetTotals = typeof sheetStatements?.[0] === 'string'
    ? sheetStatements[0].trim().replace(/;$/, '') : '';
  if (sheetMigrations.length && (sheetMigrations.length !== 1 || !Array.isArray(sheetStatements) ||
      sheetStatements.length !== 1 || !/^CREATE TABLE (?:IF NOT EXISTS )?printing_fbs_fbo_sheets\s*\([^;]+\) STRICT$/i
        .test(createSheetTotals))) {
    throw new Error('Миграция учёта листов FBS/FBO не подтверждена.');
  }
  const deletionMigrations = migrations.filter(step => step.tag === sheetDeletionTag);
  const deletion = deletionMigrations[0]?.statements;
  if (deletionMigrations.length && (deletionMigrations.length !== 1 || !Array.isArray(deletion) ||
      deletion.length !== 1 || typeof deletion[0] !== 'string' ||
      deletion[0].trim().replace(/;$/, '') !== `ALTER TABLE ${sheetTotalsTable} ADD COLUMN deleted_at TEXT`)) {
    throw new Error('Миграция удаления записей FBS/FBO не подтверждена.');
  }

  const db = new DatabaseSync(dbFile, { timeout:5000, allowExtension:false });
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const needsStocks = !stockSchema(db);
      const supplyColumns = columns(db, 'printing_supplies');
      const needsRetirement = !!retirement && !supplyColumns.has('retired');
      const needsCreationDate = !!creation && !supplyColumns.has('stock_created_at');
      const needsSheetTotals = !!createSheetTotals && !sheetTotalsSchema(db);
      const needsSheetDeletion = !!deletion && !sheetDeletionSchema(db);
      if (!needsStocks && !needsRetirement && !needsCreationDate && !needsSheetTotals && !needsSheetDeletion) {
        db.exec('COMMIT');
        return { migrated:false, backupPath:null };
      }
      const backupPath = path.join(path.dirname(dbFile),
        'printing-before-stocks-' + randomUUID() + '.sqlite');
      // Hold the writer lock while a separate read connection copies the same state, including WAL.
      const source = new DatabaseSync(dbFile, { readOnly:true, timeout:5000, allowExtension:false });
      try {
        await backup(source, backupPath);
      } finally {
        source.close();
      }
      const copy = new DatabaseSync(backupPath, { readOnly:true, allowExtension:false });
      try {
        if (copy.prepare('PRAGMA quick_check').get()?.quick_check!=='ok') {
          throw new Error('Резервная копия Печати не прошла проверку SQLite.');
        }
      } finally {
        copy.close();
      }
      if (needsStocks) for (const sql of statements) db.exec(sql);
      if (needsRetirement) db.exec(retirement[0]);
      if (needsCreationDate) db.exec(creation[0]);
      if (needsSheetTotals) db.exec(createSheetTotals);
      if (needsSheetDeletion) db.exec(deletion[0]);
      if (!stockSchema(db)) throw new Error('База не подтвердила схему запасов Печати.');
      const migratedColumns = columns(db, 'printing_supplies');
      if (retirement && !migratedColumns.has('retired')) {
        throw new Error('База не подтвердила архив поставок Печати.');
      }
      if (creation && !migratedColumns.has('stock_created_at')) {
        throw new Error('База не подтвердила дату создания запасов Печати.');
      }
      if (createSheetTotals && !sheetTotalsSchema(db)) {
        throw new Error('База не подтвердила учёт листов FBS/FBO.');
      }
      if (deletion && !sheetDeletionSchema(db)) {
        throw new Error('База не подтвердила удаление записей FBS/FBO.');
      }
      db.exec('COMMIT');
      return { migrated:true, backupPath };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
