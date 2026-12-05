import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const migrationTag = '0003_printing_stocks';
const retirementTag = '0004_printing_retirements';
const creationTag = '0005_printing_stock_creation';
const sheetTotalsTag = '0006_printing_fbs_fbo_sheets';
const sheetDeletionTag = '0007_printing_fbs_fbo_deleted_at';
const supplySheetsTag = '0008_printing_fbo_supply_sheets';
const autoAllocationTag = '0009_printing_fbo_auto_allocation';
const reviewerAccessTag = '0010_printing_reviewer_access';
const reviewerTables = {
  printing_reviewer_pin: ['singleton:INTEGER:1', 'salt:TEXT:0', 'hash:TEXT:0'],
  printing_reviewer_setup: ['token_hash:TEXT:1', 'expires_at:INTEGER:0'],
  printing_reviewer_sessions: ['token_hash:TEXT:1', 'department:TEXT:0', 'expires_at:INTEGER:0'],
};
const sheetTotalsTable = 'printing_fbs_fbo_sheets';
const autoAllocationSql = `ALTER TABLE ${sheetTotalsTable} ADD COLUMN fbo_allocation_mode TEXT NOT NULL DEFAULT 'manual' CHECK (fbo_allocation_mode IN ('manual', 'auto'))`;
const supplyPlansTable = 'printing_fbo_supply_plans';
const articleMaterialsTable = 'printing_fbo_article_materials';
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

function supplySheetsSchema(db) {
  const allocations = db.prepare(`PRAGMA table_info(${sheetTotalsTable})`).all().find(column=>column.name==='fbo_allocations');
  const plans = db.prepare(`PRAGMA table_info(${supplyPlansTable})`).all();
  const materials = db.prepare(`PRAGMA table_info(${articleMaterialsTable})`).all();
  if (!allocations && !plans.length && !materials.length) return false;
  const byName = new Map(plans.map(column=>[column.name,column]));
  const materialByName = new Map(materials.map(column=>[column.name,column]));
  const expected = {supply_id:'TEXT',revision:'INTEGER',acrylic:'INTEGER',pet:'INTEGER',updated_at:'TEXT'};
  const materialColumns = {supply_id:'TEXT',row_id:'TEXT',material:'TEXT',revision:'INTEGER'};
  const sameColumns = (map,shape) => Object.entries(shape).every(([name,type])=>map.get(name)?.type===type && map.get(name)?.notnull===1);
  const identity = (rows,map,second) => map.get('supply_id')?.pk===1 && map.get(second)?.pk===2 &&
    rows.filter(column=>column.pk>0).length===2;
  if (allocations?.type!=='TEXT' || allocations.notnull!==1 || allocations.dflt_value!=="'[]'" ||
      !sameColumns(byName,expected) || !identity(plans,byName,'revision') ||
      !sameColumns(materialByName,materialColumns) || !identity(materials,materialByName,'row_id')) {
    throw new Error('Схема учёта листов FBO по поставкам не подтверждена.');
  }
  return true;
}

function autoAllocationSchema(db) {
  const mode = db.prepare(`PRAGMA table_info(${sheetTotalsTable})`).all().find(column=>column.name==='fbo_allocation_mode');
  if (!mode) return false;
  if (mode.type!=='TEXT' || mode.notnull!==1 || mode.dflt_value!=="'manual'" || mode.pk!==0) {
    throw new Error('Схема автоматического распределения листов FBO не подтверждена.');
  }
  return true;
}

function reviewerAccessSchema(db) {
  let present = 0;
  for (const [table, expected] of Object.entries(reviewerTables)) {
    const found = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!found.length) continue;
    const actual = found.map(column => `${column.name}:${column.type}:${column.pk}`);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Схема доступа проверяющего не подтверждена.');
    present++;
  }
  if (present && present !== Object.keys(reviewerTables).length) throw new Error('Миграция доступа проверяющего установлена частично.');
  return present > 0;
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
  const supplySheetsMigrations = migrations.filter(step=>step.tag===supplySheetsTag);
  const supplySheets = supplySheetsMigrations[0]?.statements;
  if (supplySheetsMigrations.length && (supplySheetsMigrations.length!==1 || !Array.isArray(supplySheets) || supplySheets.length!==3 ||
      supplySheets.some(sql=>typeof sql!=='string') ||
      supplySheets[0].trim().replace(/;$/, '')!==
        `ALTER TABLE ${sheetTotalsTable} ADD COLUMN fbo_allocations TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(fbo_allocations) AND json_type(fbo_allocations) = 'array')` ||
      !/^CREATE TABLE printing_fbo_supply_plans\s*\([^;]+\) STRICT$/i.test(supplySheets[1].trim().replace(/;$/, '')) ||
      !/^CREATE TABLE printing_fbo_article_materials\s*\([^;]+\) STRICT$/i.test(supplySheets[2].trim().replace(/;$/, '')))) {
    throw new Error('Миграция учёта листов FBO по поставкам не подтверждена.');
  }
  const autoAllocationMigrations = migrations.filter(step=>step.tag===autoAllocationTag);
  const autoAllocation = autoAllocationMigrations[0]?.statements;
  if (autoAllocationMigrations.length && (autoAllocationMigrations.length!==1 || !Array.isArray(autoAllocation) ||
      autoAllocation.length!==1 || typeof autoAllocation[0]!=='string' ||
      autoAllocation[0].trim().replace(/;$/, '')!==autoAllocationSql)) {
    throw new Error('Миграция автоматического распределения листов FBO не подтверждена.');
  }
  const reviewerMigrations = migrations.filter(step => step.tag === reviewerAccessTag);
  const reviewerAccess = reviewerMigrations[0]?.statements;
  const reviewerTableNames = Object.keys(reviewerTables);
  if (reviewerMigrations.length && (reviewerMigrations.length !== 1 || !Array.isArray(reviewerAccess) ||
      reviewerAccess.length !== reviewerTableNames.length || reviewerAccess.some((sql, index) => typeof sql !== 'string' ||
        !new RegExp(`^CREATE TABLE IF NOT EXISTS ${reviewerTableNames[index]}\\s*\\([^;]+\\) STRICT$`, 'i')
          .test(sql.trim().replace(/;$/, ''))))) {
    throw new Error('Миграция доступа проверяющего не подтверждена.');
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
      const needsSupplySheets = !!supplySheets && !supplySheetsSchema(db);
      const needsAutoAllocation = !!autoAllocation && !autoAllocationSchema(db);
      const needsReviewerAccess = !!reviewerAccess && !reviewerAccessSchema(db);
      if (!needsStocks && !needsRetirement && !needsCreationDate && !needsSheetTotals && !needsSheetDeletion &&
          !needsSupplySheets && !needsAutoAllocation && !needsReviewerAccess) {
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
      if (needsSupplySheets) for (const sql of supplySheets) db.exec(sql);
      if (needsAutoAllocation) db.exec(autoAllocationSql);
      if (needsReviewerAccess) for (const sql of reviewerAccess) db.exec(sql);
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
      if (supplySheets && !supplySheetsSchema(db)) {
        throw new Error('База не подтвердила учёт листов FBO по поставкам.');
      }
      if (autoAllocation && !autoAllocationSchema(db)) {
        throw new Error('База не подтвердила автоматическое распределение листов FBO.');
      }
      if (reviewerAccess && !reviewerAccessSchema(db)) throw new Error('База не подтвердила доступ проверяющего.');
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
