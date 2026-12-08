"""Server-side password strength rule.

Mirrors server/AMS.API/Data/PasswordPolicy.cs so both backends accept the same
passwords and return the same message.
"""

MIN_LENGTH = 8
MAX_LENGTH = 128

MESSAGE = (
    "Password must be 8-128 characters and include an uppercase letter, "
    "a lowercase letter, a digit and a symbol."
)


def is_valid(password):
    if not password:
        return False
    if len(password) < MIN_LENGTH or len(password) > MAX_LENGTH:
        return False

    lower = upper = digit = symbol = False
    for ch in password:
        if ch.islower():
            lower = True
        elif ch.isupper():
            upper = True
        elif ch.isdigit():
            digit = True
        else:
            symbol = True
    return lower and upper and digit and symbol
