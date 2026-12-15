import { describe, expect, it } from 'vitest'
import { parseQuick } from './parse'

const NOW = new Date(2026, 11, 13, 11, 0) // Sun 13 Dec 2026, 11:00
const p = (s: string) => parseQuick(s, NOW)
const hm = (ms: unknown) => { const d = new Date(ms as number); return [d.getDate(), d.getHours(), d.getMinutes()] }

describe('parseQuick', () => {
  it('bill with tomorrow + time + amount', () => {
    const r = p('kal 5 baje bijli bill 1200')
    expect(r.type).toBe('bill')
    expect(r.fields.amount).toBe(1200)
    expect(hm(r.fields.due)).toEqual([14, 17, 0])
    expect(r.fields.title).toBe('Bijli bill')
  })
  it('daily medicine at night', () => {
    const r = p('roz raat 9 baje BP ki dawai yaad dilana')
    expect(r.type).toBe('med')
    expect(r.fields.times).toEqual(['21:00'])
    expect(r.fields.name).toBe('BP')
  })
  it('task with daily repeat', () => {
    const r = p('har roz subah 7 baje gym jana')
    expect(r.type).toBe('task')
    expect(r.fields.repeat).toBe('daily')
    expect(hm(r.fields.due)).toEqual([14, 7, 0]) // 7am already passed today -> tomorrow
  })
  it('expense', () => {
    const r = p('200 ka petrol')
    expect(r.type).toBe('expense')
    expect(r.fields.amount).toBe(200)
    expect(r.fields.category).toBe('Travel')
  })
  it('lent money', () => {
    const r = p('rahul ko 500 udhaar diye')
    expect(r.type).toBe('expense')
    expect(r.fields.kind).toBe('lent')
    expect(r.fields.person).toBe('Rahul')
  })
  it('where is it', () => {
    const r = p('passport almari ke upar wale drawer me rakha hai')
    expect(r.type).toBe('item')
    expect(r.fields.title).toBe('Passport')
    expect(r.fields.place).toContain('almari')
  })
  it('birthday with date', () => {
    const r = p('maa ka birthday 5 march')
    expect(r.type).toBe('date')
    expect(r.fields.kind).toBe('birthday')
    expect(new Date(r.fields.date as number).getMonth()).toBe(2)
  })
  it('weekday and pm', () => {
    const r = p('friday 3pm dentist appointment')
    expect(r.type).toBe('task')
    expect(hm(r.fields.due)).toEqual([18, 15, 0])
  })
})

it('who owes whom, in plain Hinglish', () => {
  expect(parseQuick('mujhe ramesh ko 300 dene hain')).toMatchObject({ type: 'expense', fields: { kind: 'borrowed', person: 'Ramesh', amount: 300 } })
  expect(parseQuick('rahul se 500 lene hain')).toMatchObject({ type: 'expense', fields: { kind: 'lent', person: 'Rahul', amount: 500 } })
  expect(parseQuick('rahul ko 500 udhaar diye')).toMatchObject({ fields: { kind: 'lent', person: 'Rahul' } })
  expect(parseQuick('ramesh se 200 liye')).toMatchObject({ fields: { kind: 'borrowed', person: 'Ramesh' } })
})
