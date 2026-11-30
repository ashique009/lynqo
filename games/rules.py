import re
import random
from copy import deepcopy
from .question_banks import WOULD_YOU_RATHER_QUESTIONS, KNOW_ME_QUESTIONS

WIN_LINES = [
    (0, 1, 2), (3, 4, 5), (6, 7, 8),
    (0, 3, 6), (1, 4, 7), (2, 5, 8),
    (0, 4, 8), (2, 4, 6),
]

RPS_BEATS = {
    'rock': 'scissors',
    'scissors': 'paper',
    'paper': 'rock',
}

WORD_REGEX = re.compile(r'^[A-Z]{3,12}$')
LETTER_REGEX = re.compile(r'^[A-Z]$')


class GameRuleError(Exception):
    pass


def initialize_game_state(game_type, initiator_id, opponent_id):
    p1 = str(initiator_id)
    p2 = str(opponent_id)

    if game_type == 'tic_tac_toe':
        return {
            'board': [None] * 9,
            'symbols': {p1: 'X', p2: 'O'},
            'winning_line': None,
            'moves_count': 0,
        }, initiator_id

    if game_type == 'would_you_rather':
        questions = random.sample(WOULD_YOU_RATHER_QUESTIONS, min(10, len(WOULD_YOU_RATHER_QUESTIONS)))
        return {
            'total_rounds': len(questions),
            'round_index': 0,
            'questions': questions,
            'submissions': {},
            'history': [],
            'match_count': 0,
            'match_percentage': 0,
        }, None

    if game_type == 'word_guessing':
        return {
            'total_rounds': 2,
            'round_index': 0,
            'phase': 'setting_word',
            'setter_id': initiator_id,
            'guesser_id': opponent_id,
            'secret_word': '',
            'word_length': 0,
            'guessed_letters': [],
            'wrong_letters': [],
            'max_wrong': 6,
            'remaining_attempts': 6,
            'scores': {p1: 0, p2: 0},
            'history': [],
        }, initiator_id

    if game_type == 'rock_paper_scissors':
        return {
            'total_rounds': 5,
            'round_index': 0,
            'submissions': {},
            'scores': {p1: 0, p2: 0},
            'history': [],
        }, None

    if game_type == 'know_me':
        questions = random.sample(KNOW_ME_QUESTIONS, min(10, len(KNOW_ME_QUESTIONS)))
        return {
            'total_rounds': len(questions),
            'round_index': 0,
            'questions': questions,
            'subject_id': initiator_id,
            'guesser_id': opponent_id,
            'submissions': {},
            'scores': {p1: 0, p2: 0},
            'attempts_by_guesser': {p1: 0, p2: 0},
            'history': [],
        }, None

    raise GameRuleError(f"Unsupported game type: {game_type}")


def apply_move(session, user_id, payload):
    """
    Validate and apply a move to session.state.
    Returns (new_state, next_turn_user_id, is_completed, winner_id, is_draw).
    """
    state = deepcopy(session.state)
    p1 = str(session.initiator_id)
    p2 = str(session.opponent_id)
    uid_str = str(user_id)
    game_type = session.game_type

    if game_type == 'tic_tac_toe':
        if session.current_turn_user_id != user_id:
            raise GameRuleError("It is not your turn.")
        cell = payload.get('cell')
        if not isinstance(cell, int) or cell < 0 or cell > 8:
            raise GameRuleError("Invalid board cell.")
        board = state['board']
        if board[cell] is not None:
            raise GameRuleError("That cell is already taken.")

        symbol = state['symbols'][uid_str]
        board[cell] = symbol
        state['moves_count'] = state.get('moves_count', 0) + 1

        for a, b, c in WIN_LINES:
            if board[a] and board[a] == board[b] == board[c]:
                state['winning_line'] = [a, b, c]
                return state, None, True, user_id, False

        if all(cell_val is not None for cell_val in board):
            return state, None, True, None, True

        next_turn = session.opponent_id if user_id == session.initiator_id else session.initiator_id
        return state, next_turn, False, None, False

    if game_type == 'would_you_rather':
        choice = payload.get('choice')
        if choice not in ('A', 'B'):
            raise GameRuleError("Choice must be 'A' or 'B'.")
        submissions = state.setdefault('submissions', {})
        if uid_str in submissions:
            raise GameRuleError("You have already answered this question.")
        submissions[uid_str] = choice

        if p1 in submissions and p2 in submissions:
            idx = state['round_index']
            q = state['questions'][idx]
            matched = submissions[p1] == submissions[p2]
            if matched:
                state['match_count'] = state.get('match_count', 0) + 1
            state['history'].append({
                'round': idx + 1,
                'question_id': q['id'],
                'option_a': q['option_a'],
                'option_b': q['option_b'],
                'answers': {p1: submissions[p1], p2: submissions[p2]},
                'matched': matched,
            })
            state['submissions'] = {}
            total = state['total_rounds']
            if idx + 1 >= total:
                state['match_percentage'] = round((state['match_count'] / total) * 100)
                return state, None, True, None, False
            state['round_index'] = idx + 1
        return state, None, False, None, False

    if game_type == 'word_guessing':
        phase = state.get('phase')
        if phase == 'setting_word':
            if user_id != state['setter_id']:
                raise GameRuleError("Only the word setter can submit the secret word.")
            raw_word = str(payload.get('word', '')).strip().upper()
            if not WORD_REGEX.match(raw_word):
                raise GameRuleError("Word must be 3 to 12 English letters (A-Z) with no spaces.")
            state['secret_word'] = raw_word
            state['word_length'] = len(raw_word)
            state['guessed_letters'] = []
            state['wrong_letters'] = []
            state['remaining_attempts'] = state.get('max_wrong', 6)
            state['phase'] = 'guessing'
            return state, state['guesser_id'], False, None, False

        if phase == 'guessing':
            if user_id != state['guesser_id']:
                raise GameRuleError("Only the guesser can guess letters.")
            letter = str(payload.get('letter', '')).strip().upper()
            if not LETTER_REGEX.match(letter):
                raise GameRuleError("Please enter a single letter (A-Z).")
            if letter in state['guessed_letters']:
                raise GameRuleError(f"Letter '{letter}' was already guessed.")

            state['guessed_letters'].append(letter)
            secret = state['secret_word']
            if letter not in secret:
                state['wrong_letters'].append(letter)
                state['remaining_attempts'] = max(0, state['remaining_attempts'] - 1)

            all_revealed = all(ch in state['guessed_letters'] for ch in secret)
            out_of_attempts = state['remaining_attempts'] <= 0

            if all_revealed or out_of_attempts:
                setter_id = state['setter_id']
                guesser_id = state['guesser_id']
                if all_revealed:
                    points = max(2, 10 - len(state['wrong_letters']))
                    state['scores'][str(guesser_id)] += points
                    round_winner = guesser_id
                else:
                    state['scores'][str(setter_id)] += 5
                    round_winner = setter_id

                state['history'].append({
                    'round': state['round_index'] + 1,
                    'setter_id': setter_id,
                    'guesser_id': guesser_id,
                    'secret_word': secret,
                    'guessed_letters': list(state['guessed_letters']),
                    'wrong_count': len(state['wrong_letters']),
                    'solved': all_revealed,
                    'round_winner_id': round_winner,
                })

                if state['round_index'] + 1 >= state['total_rounds']:
                    s1 = state['scores'][p1]
                    s2 = state['scores'][p2]
                    if s1 > s2:
                        return state, None, True, session.initiator_id, False
                    if s2 > s1:
                        return state, None, True, session.opponent_id, False
                    return state, None, True, None, True

                # Swap roles for next round
                state['round_index'] += 1
                state['phase'] = 'setting_word'
                state['setter_id'], state['guesser_id'] = guesser_id, setter_id
                state['secret_word'] = ''
                state['word_length'] = 0
                state['guessed_letters'] = []
                state['wrong_letters'] = []
                state['remaining_attempts'] = state.get('max_wrong', 6)
                return state, state['setter_id'], False, None, False

            return state, state['guesser_id'], False, None, False

        raise GameRuleError("Invalid word guessing phase.")

    if game_type == 'rock_paper_scissors':
        choice = str(payload.get('choice', '')).lower()
        if choice not in RPS_BEATS:
            raise GameRuleError("Choice must be rock, paper, or scissors.")
        submissions = state.setdefault('submissions', {})
        if uid_str in submissions:
            raise GameRuleError("You have already locked in your choice for this round.")
        submissions[uid_str] = choice

        if p1 in submissions and p2 in submissions:
            c1 = submissions[p1]
            c2 = submissions[p2]
            if c1 == c2:
                round_winner = None
            elif RPS_BEATS[c1] == c2:
                round_winner = session.initiator_id
                state['scores'][p1] += 1
            else:
                round_winner = session.opponent_id
                state['scores'][p2] += 1

            state['history'].append({
                'round': state['round_index'] + 1,
                'choices': {p1: c1, p2: c2},
                'winner_id': round_winner,
            })
            state['submissions'] = {}

            if state['round_index'] + 1 >= state['total_rounds']:
                s1 = state['scores'][p1]
                s2 = state['scores'][p2]
                if s1 > s2:
                    return state, None, True, session.initiator_id, False
                if s2 > s1:
                    return state, None, True, session.opponent_id, False
                return state, None, True, None, True

            state['round_index'] += 1
        return state, None, False, None, False

    if game_type == 'know_me':
        answer_idx = payload.get('answer_index')
        idx = state['round_index']
        q = state['questions'][idx]
        if not isinstance(answer_idx, int) or answer_idx < 0 or answer_idx >= len(q['options']):
            raise GameRuleError("Invalid answer option.")

        submissions = state.setdefault('submissions', {})
        if uid_str in submissions:
            raise GameRuleError("You have already submitted for this question.")
        submissions[uid_str] = answer_idx

        if p1 in submissions and p2 in submissions:
            subj_str = str(state['subject_id'])
            guess_str = str(state['guesser_id'])
            subj_ans = submissions[subj_str]
            guess_ans = submissions[guess_str]
            correct = subj_ans == guess_ans
            state['attempts_by_guesser'][guess_str] = state['attempts_by_guesser'].get(guess_str, 0) + 1
            if correct:
                state['scores'][guess_str] += 1

            state['history'].append({
                'round': idx + 1,
                'question_id': q['id'],
                'prompt': q['prompt'],
                'options': q['options'],
                'subject_id': state['subject_id'],
                'guesser_id': state['guesser_id'],
                'subject_answer': subj_ans,
                'guesser_answer': guess_ans,
                'correct': correct,
            })
            state['submissions'] = {}

            if idx + 1 >= state['total_rounds']:
                s1 = state['scores'][p1]
                s2 = state['scores'][p2]
                if s1 > s2:
                    return state, None, True, session.initiator_id, False
                if s2 > s1:
                    return state, None, True, session.opponent_id, False
                return state, None, True, None, True

            state['round_index'] = idx + 1
            # Alternate subject and guesser each round
            state['subject_id'], state['guesser_id'] = state['guesser_id'], state['subject_id']
        return state, None, False, None, False

    raise GameRuleError("Unknown game type.")


def sanitize_state_for_user(session, user_id):
    """
    Return a copy of session.state with all secret/unrevealed opponent inputs stripped.
    """
    state = deepcopy(session.state or {})
    uid_str = str(user_id)
    game_type = session.game_type

    if game_type == 'would_you_rather':
        subs = state.pop('submissions', {})
        state['my_submitted'] = uid_str in subs
        state['my_choice'] = subs.get(uid_str)
        state['opponent_submitted'] = any(k != uid_str for k in subs.keys())
        idx = state.get('round_index', 0)
        questions = state.get('questions', [])
        state['current_question'] = questions[idx] if idx < len(questions) else None
        state.pop('questions', None)
        return state

    if game_type == 'word_guessing':
        secret = state.pop('secret_word', '')
        guessed = state.get('guessed_letters', [])
        if state.get('phase') == 'guessing' and secret:
            state['masked_word'] = [ch if ch in guessed else '_' for ch in secret]
        else:
            state['masked_word'] = []
        return state

    if game_type == 'rock_paper_scissors':
        subs = state.pop('submissions', {})
        state['my_submitted'] = uid_str in subs
        state['my_choice'] = subs.get(uid_str)
        state['opponent_submitted'] = any(k != uid_str for k in subs.keys())
        return state

    if game_type == 'know_me':
        subs = state.pop('submissions', {})
        state['my_submitted'] = uid_str in subs
        state['my_choice'] = subs.get(uid_str)
        state['opponent_submitted'] = any(k != uid_str for k in subs.keys())
        idx = state.get('round_index', 0)
        questions = state.get('questions', [])
        state['current_question'] = questions[idx] if idx < len(questions) else None
        state.pop('questions', None)
        return state

    return state
