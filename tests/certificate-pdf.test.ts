import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { FONTS, renderCertificate } from '../src/lib/certificate-pdf';

test('certificate fonts are TTF, because letters from other formats silently disappear', async () => {
    for (const [name, path] of Object.entries(FONTS)) {
        assert.equal((await readFile(path)).readUInt32BE(0), 0x00010000, name);
    }
});

test('a certificate is one page, embeds a font for each script, and copes with long names', async () => {
    const render = async (learnerName: string) =>
        (await renderCertificate({
            code: 'LW-AAAA-BBBB-CCCC', learnerName, courseName: 'Course '.repeat(30),
            issuedAt: new Date('2027-01-01T00:00:00Z'), url: 'https://example.test/certificates/LW-AAAA-BBBB-CCCC',
        })).toString('latin1');
    const plain = await render('Anna '.repeat(40));
    assert.equal(plain.match(/\/Type \/Page\b/g)?.length, 1);
    assert.doesNotMatch(plain, /NotoSans/);
    const mixed = await render('අදීෂා கிருஷ்ணன் Иван');
    for (const font of [/NotoSansSinhala/, /NotoSansTamil/, /DejaVuSans-Bold/]) assert.match(mixed, font);
});
