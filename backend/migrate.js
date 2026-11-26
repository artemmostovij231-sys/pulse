import 'dotenv/config';
import fs from 'node:fs';
import { pool } from './db.js';

const sql = fs.readFileSync(new URL('../database/schema.sql', import.meta.url), 'utf8');
await pool.query(sql);
console.log('Схема базы данных применена.');
await pool.end();
