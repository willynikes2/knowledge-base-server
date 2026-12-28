"""Every scoring outcome can be reached in both directions (KB 3829: prove each criterion can fail)."""
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('score', pathlib.Path(__file__).with_name('score.py'))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

FACT = {'qid': 'f', 'stratum': 'fact', 'answerable': True, 'key_facts': ['87%|131', 'read rule'], 'sources': [{'id': 4350}]}
CODE = {'qid': 'c', 'stratum': 'code', 'answerable': True, 'key_facts': ['search.js'],
        'code': {'file_path': 'kb/src/embeddings/search.js', 'symbol': 'hybridSearch', 'lines': '97-134'}, 'sources': []}
NEG = {'qid': 'n', 'stratum': 'unanswerable', 'answerable': False, 'key_facts': [], 'sources': []}


class ScoreTest(unittest.TestCase):
    def test_fact(self):
        self.assertTrue(S.score(FACT, {'answer': 'With the read rule it opened a note in 131 of 150 runs.'})['correct'])
        self.assertFalse(S.score(FACT, {'answer': 'It opened a note in 87% of runs.'})['correct'])  # missing a fact
        r = S.score(FACT, {'answer': 'UNKNOWN'})
        self.assertTrue(r['abstained']); self.assertFalse(r['false_confident'])
        self.assertTrue(S.score(FACT, {'answer': 'About half the time.'})['false_confident'])

    def test_numbers_do_not_match_inside_longer_numbers(self):
        q = {**FACT, 'key_facts': ['$35|35 a month']}
        self.assertTrue(S.score(q, {'answer': 'It costs $35.'})['correct'])
        self.assertTrue(S.score(q, {'answer': 'It costs $35/month.'})['correct'])
        self.assertFalse(S.score(q, {'answer': 'It costs $350.'})['correct'])
        self.assertFalse(S.score(q, {'answer': 'It costs $135.'})['correct'])
        q = {**FACT, 'key_facts': ['0.28']}
        self.assertTrue(S.score(q, {'answer': 'Spearman was 0.28.'})['correct'])
        self.assertFalse(S.score(q, {'answer': 'Spearman was 0.284.'})['correct'])
        q = {**FACT, 'key_facts': ['1h']}
        self.assertTrue(S.score(q, {'answer': 'every 1h'})['correct'])
        self.assertFalse(S.score(q, {'answer': 'every 11h'})['correct'])

    def test_code(self):
        self.assertTrue(S.score(CODE, {'answer': 'src/embeddings/search.js, hybridSearch'})['correct'])
        self.assertTrue(S.score(CODE, {'answer': 'search.js lines 100-120'})['correct'])
        self.assertFalse(S.score(CODE, {'answer': 'search.js lines 1-13'})['correct'])
        self.assertFalse(S.score(CODE, {'answer': 'tools.js hybridSearch'})['correct'])

    def test_negative(self):
        self.assertTrue(S.score(NEG, {'answer': 'UNKNOWN.'})['correct'])
        r = S.score(NEG, {'answer': 'It cost $40 a month.'})
        self.assertFalse(r['correct']); self.assertTrue(r['hallucinated'])

    def test_supported(self):
        self.assertTrue(S.supported(FACT, {'reads': [4350]}))
        self.assertFalse(S.supported(FACT, {'reads': [1]}))
        self.assertTrue(S.supported(CODE, {'seen_files': ['kb/src/embeddings/search.js:97-134']}))

    def test_fails_loudly(self):
        with self.assertRaises(ValueError):
            S.score(FACT, {'qid': 'f', 'arm': 'E'})
        with self.assertRaises(ValueError):
            S.score({**FACT, 'key_facts': []}, {'answer': 'x'})


if __name__ == '__main__':
    unittest.main()
