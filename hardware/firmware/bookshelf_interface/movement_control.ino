Action rawAction() {
  int a0 = analogRead(A0);
  int a1 = analogRead(A1);
  if (a0 > CLICK_T) return CLICK;
  if (a0 < LOW_T)   return UP;
  if (a0 > HIGH_T)  return DOWN;
  if (a1 < LOW_T)   return LEFT;
  if (a1 > HIGH_T)  return RIGHT;
  return NONE;
}

Action ReadJoystickAction()
{
  Action reading = rawAction();
  if(reading != lastReading)
  {
    lastReading = reading;
    lastChange = millis();
  }

  if(millis() - lastChange > DEBOUNCE_TIME && reading != stableAction)
  {
    stableAction = reading;
    holdTimer = millis();
    repeatTimer = millis();
    return stableAction;
  }

  if(stableAction != Action::NONE && stableAction != Action::CLICK 
    && millis() - holdTimer > HOLD_TIME && millis() - repeatTimer > REPEAT_TIME)
  {
      repeatTimer = millis();
      return stableAction;
  }

  return Action::NONE;
}

void ControlInterfaceIndex(Action action)
{
  switch(action)
  {
    case NONE:
      break;
    case UP:
      currentIndex--;
      break;
    case DOWN:
      currentIndex++;
      break;
  }
  if(currentIndex < 0)
    currentIndex = 0;
  if(currentIndex >= currentMenuSize)
    currentIndex = currentMenuSize - 1;
}

void InteractCurrentButton()
{
  Book currentBook = books[currentIndex];
  Serial.print("Shelf number: ");
  Serial.println(currentBook.shelfNumber);
  Serial.print("Current slot: ");
  Serial.println(currentBook.slotNumber);
}