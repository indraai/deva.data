"use strict";
// Data Deva Drain Tests
// Copyright ©2000-2026 Quinn Michaels; All rights reserved. 
// Owner Signature Required For Lawful Use.
// Distributed under VLA:65814584762682543912 LICENSE.md
// Wednesday, December 2, 2026 - 12:37:06 PM PST

// Place this file next to index.test.js in the package root.
// Keep it as its own file so node --test runs it in a separate process.
// Data's func methods live in a shared module, and Deva Core binds them
// to the first instance that loads, so these tests should not share a
// process with the main suite.
// run with: npm test
// The drain tests use a fake MongoDB client in code, so they run without a server.

import test from 'node:test';
import assert from 'node:assert/strict';
import core from '@indra.ai/deva/package.json' with {type:'json'};
import pkg from './package.json' with {type:'json'};
import DATA from './index.js';

const client = () => ({
	id: '00000000000000000000',
	key: 'client',
	VLA: structuredClone(core.VLA),
	prompt: {
		emoji: '🧪',
		text: 'client',
		colors: {
			label: {R: 2, G: 229, B: 77},
			text: {R: 2, G: 229, B: 77},
		},
	},
	profile: {
		id: '00000000000000000000',
		name: 'Test Client',
		describe: 'Test client for Data Deva',
		lang: 'en',
		locale: 'en-US',
		currency: 'USD',
	},
	features: {
		license: {
			concerns: [],
			global: [],
			devas: {
				data: structuredClone(pkg.VLA),
			},
		},
		data: {
			concerns: [],
			global: {mongo: {uri: 'mongodb://127.0.0.1:27017', database: 'deva_data_test_global'}},
			devas: {data: {mongo: {uri: 'mongodb://127.0.0.1:27017', database: 'deva_data_test_personal'}}},
		},
	},
});

// a fake MongoDB client for the drain tests: insertOne and updateOne hand back a
// deferred promise the test settles by hand, and every settled write and the
// close are pushed to events so the test can check the order.
const fakeClient = (events, writes) => ({
	connect: async () => {},
	db: () => ({
		collection: collection => ({
			insertOne: packet => {
				let release, fail;
				const write = new Promise((res, rej) => {release = res; fail = rej;});
				writes.push({op: 'insertOne', collection, packet, release, fail});
				return write.finally(() => events.push(`write:${packet.id.uid}`));
			},
			updateOne: (filter, update) => {
				let release, fail;
				const write = new Promise((res, rej) => {release = res; fail = rej;});
				writes.push({op: 'updateOne', collection, filter, update, release, fail});
				return write.finally(() => events.push(`write:update:${collection}`));
			},
		}),
	}),
	close: async () => {events.push('close');},
});
const tick = (ms = 50) => new Promise(r => setTimeout(r, ms));

// start Data Deva and swap its MongoClient for the fake one.
async function drainDeva() {
	await DATA.init(client());
	if (DATA.modules.client) await DATA.modules.client.close(); // the real client never connected, close it before the swap
	const events = [], writes = [];
	DATA.modules.client = fakeClient(events, writes);
	return {events, writes};
}

test('onStop waits for a pending insert before client.close', async () => {
	assert.equal(pkg.data.vars.pending, false, 'vars.pending starts false in the package');
	const {events, writes} = await drainDeva();
	assert.ok(DATA.vars.pending instanceof Set, 'onReady makes vars.pending a Set');
	const logged = DATA.func.insert({
		database: 'deva_data_test_global',
		collection: 'draincheck',
		data: {id: {uid: 'drain-ins-1'}, content: 'pending insert'},
	});
	assert.equal(DATA.vars.pending.size, 1, 'the in-flight insert is tracked');
	const stopped = DATA.stop();
	await tick();
	assert.deepEqual(events, [], 'client.close waits while the insert is pending');
	writes[0].release({acknowledged: true, insertedId: '000000000000000000000000'});
	assert.equal((await logged).acknowledged, true, 'the insert finishes');
	const data = await stopped;
	assert.deepEqual(events, ['write:drain-ins-1', 'close'], 'the insert settles before client.close');
	assert.equal(data.key, 'shutdown', 'the chain still ends on shutdown');
});

test('onStop waits for a pending update before client.close', async () => {
	const {events, writes} = await drainDeva();
	const logged = DATA.func.update({
		collection: 'draincheck',
		id: '000000000000000000000000',
		data: {content: 'pending update'},
	});
	assert.equal(DATA.vars.pending.size, 1, 'the in-flight update is tracked');
	const stopped = DATA.stop();
	await tick();
	assert.deepEqual(events, [], 'client.close waits while the update is pending');
	writes[0].release({acknowledged: true, modifiedCount: 1});
	assert.equal((await logged).acknowledged, true, 'the update finishes');
	const data = await stopped;
	assert.deepEqual(events, ['write:update:draincheck', 'close'], 'the update settles before client.close');
	assert.equal(data.key, 'shutdown', 'the chain still ends on shutdown');
});

// the data:history listener calls func.insert without the caller waiting, so onStop has to drain it.
test('onStop drains a write started by the data:history listener', async () => {
	const {events, writes} = await drainDeva();
	DATA.talk('data:history', {
		id: {uid: 'drain-hist-1'},
		client: {id: '00000000000000000000'},
		agent: {id: pkg.id, key: 'data'},
		q: {id: 'hq', text: 'drain history question'},
		a: {id: 'ha', text: 'drain history answer', agent: {key: 'data'}},
		created: Date.now(),
	});
	await tick(20);
	assert.equal(writes.length, 1, 'the listener started a write');
	assert.equal(writes[0].collection, 'history', 'the listener writes to the history collection');
	assert.equal(DATA.vars.pending.size, 1, 'the listener write is tracked');
	const stopped = DATA.stop();
	await tick();
	assert.deepEqual(events, [], 'client.close waits while the listener write is pending');
	writes[0].release({acknowledged: true});
	await stopped;
	assert.deepEqual(events, ['write:drain-hist-1', 'close'], 'the listener write settles before client.close');
});

test('a failed pending insert hard fails and does not block client.close', async () => {
	const {events, writes} = await drainDeva();
	const prompts = [];
	const onErrorPrompt = DATA.vars.messages.error; // read it now, shutdown clears vars
	DATA.listen('devacore:prompt', packet => prompts.push(packet.text));
	const logged = DATA.func.insert({
		database: 'deva_data_test_global',
		collection: 'draincheck',
		data: {id: {uid: 'drain-fail-1'}, content: 'pending fail'},
	});
	const stopped = DATA.stop();
	await tick();
	assert.deepEqual(events, [], 'client.close waits while the insert is pending');
	writes[0].fail(new Error('fake write failure'));
	await assert.rejects(logged, {message: 'fake write failure'}, 'insert rejects with the raw write error');
	assert.ok(!prompts.includes(onErrorPrompt), 'the failure does not go through onError');
	const data = await stopped;
	assert.deepEqual(events, ['write:drain-fail-1', 'close'], 'client.close still runs after the failed write');
	assert.equal(data.key, 'shutdown');
});
