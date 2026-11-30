import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const migrationTag = '0003_printing_stocks';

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

  const db = new DatabaseSync(dbFile, { timeout:5000, allowExtension:false });
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (stockSchema(db)) {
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
      for (const sql of statements) db.exec(sql);
      if (!stockSchema(db)) throw new Error('База не подтвердила схему запасов Печати.');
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
